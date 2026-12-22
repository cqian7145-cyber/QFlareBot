import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/utils/crypto';
import {
  createTestDeliveryHarness,
  MIGRATION_0001_PATH,
  ROLLBACK_0001_PATH,
} from './test-harness';

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

describe('Phase 6 — 7.1 安全边界与权限隔离验收测试', () => {
  it('1. 私有 R2 Bucket 默认禁止一切无签名或伪造签名的直接读取', async () => {
    const h = createTestDeliveryHarness();
    const content = new TextEncoder().encode('机密商业计划书核心数据');

    const res = await h.app.request(
      'https://download.xizimist.com/api/files',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ownerId: 'qq:user_a',
          filename: '机密计划.docx',
          contentBase64: toBase64(content),
          autoCreateShare: true,
        }),
      },
      h.env
    );
    expect(res.status).toBe(201);
    const data = (await res.json()) as { file: { storageKey: string } };

    // 直接请求私有 R2 地址（无签名）必须被 403 拒绝
    const rawR2Url = `https://${h.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${h.env.R2_BUCKET_NAME}/${data.file.storageKey}`;
    const unsignedResp = await h.r2.handleS3HttpRequest(new Request(rawR2Url));
    expect(unsignedResp.status).toBe(403);

    // 伪造签名请求也必须被 403 拒绝
    const forgedUrl = `${rawR2Url}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${h.env.R2_ACCESS_KEY_ID}/20261222/auto/s3/aws4_request&X-Amz-Date=20261222T120000Z&X-Amz-Expires=300&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef`;
    const forgedResp = await h.r2.handleS3HttpRequest(new Request(forgedUrl));
    expect(forgedResp.status).toBe(403);
  });

  it('2. 未授权用户无法调用管理 API 或下载私有文件', async () => {
    const h = createTestDeliveryHarness();

    const noAuth = await h.app.request('https://download.xizimist.com/api/files', {}, h.env);
    expect(noAuth.status).toBe(401);

    const badAuth = await h.app.request(
      'https://download.xizimist.com/api/files',
      { headers: { Authorization: 'Bearer wrong_token_123' } },
      h.env
    );
    expect(badAuth.status).toBe(401);

    // 猜测随机 Token 请求 /d/:token 必须返回 404
    const guessed = await h.app.request(
      'https://download.xizimist.com/d/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      {},
      h.env
    );
    expect(guessed.status).toBe(404);
  });

  it('3. Token 具备 >=256-bit 随机熵，D1 仅保存 SHA-256 哈希，且全链路日志零明文泄露', async () => {
    const h = createTestDeliveryHarness();
    const bytes = new TextEncoder().encode('Token entropy and redaction check');

    const createRes = await h.app.request(
      'https://download.xizimist.com/api/files',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ownerId: 'qq:user_entropy',
          filename: '安全审计.pdf',
          contentBase64: toBase64(bytes),
          autoCreateShare: { ttlSeconds: 3600, maxDownloads: 5 },
        }),
      },
      h.env
    );
    expect(createRes.status).toBe(201);
    const body = (await createRes.json()) as {
      share: { id: string; token: string; sharePageUrl: string; directDownloadUrl: string };
    };

    const token = body.share.token;
    // 32 bytes Base64URL without padding = 43 chars (256 bits)
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // 检查 D1 数据库：必须只存 SHA-256(token)，绝不能出现明文 token
    const expectedHash = await sha256Hex(token);
    const dbRow = h.d1.sqlite
      .prepare('SELECT * FROM file_shares WHERE id = ?')
      .get(body.share.id) as Record<string, unknown>;
    expect(dbRow.token_hash).toBe(expectedHash);
    expect(JSON.stringify(dbRow)).not.toContain(token);

    // 触发 /s/:token、/d/:token、/api/shares/:token 访问，检查所有日志绝不泄露完整 token
    await h.app.request(body.share.sharePageUrl, {}, h.env);
    await h.app.request(`${body.share.directDownloadUrl}?leak_test=secret_param`, {}, h.env);
    await h.app.request(
      `https://download.xizimist.com/api/shares/${token}`,
      {
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'X-Owner-Id': 'qq:user_entropy',
        },
      },
      h.env
    );

    expect(h.logs.length).toBeGreaterThanOrEqual(4);
    for (const line of h.logs) {
      expect(line).not.toContain(token);
      expect(line).not.toContain('secret_param');
    }
  });

  it('4. Token 过期与主动撤销后入口立即失效，且已签发短期 R2 签名在超期后同样失效', async () => {
    const h = createTestDeliveryHarness();
    const bytes = new TextEncoder().encode('Revocation and expiry test');

    const createRes = await h.app.request(
      'https://download.xizimist.com/api/files',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ownerId: 'qq:owner_1',
          filename: '路演PPT.pptx',
          contentBase64: toBase64(bytes),
          autoCreateShare: { ttlSeconds: 600 },
        }),
      },
      h.env
    );
    const created = (await createRes.json()) as {
      file: { id: string };
      share: { token: string };
    };

    // 先签发第 1 条链接并主动撤销
    const revokeRes = await h.app.request(
      `https://download.xizimist.com/api/shares/${created.share.token}/revoke`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'X-Owner-Id': 'qq:owner_1',
        },
      },
      h.env
    );
    expect(revokeRes.status).toBe(200);

    // 撤销后 /s/:token 和 /d/:token 必须立即返回 410 Gone
    const afterRevokeLanding = await h.app.request(
      `https://download.xizimist.com/s/${created.share.token}`,
      {},
      h.env
    );
    expect(afterRevokeLanding.status).toBe(410);
    expect(await afterRevokeLanding.text()).toContain('已被撤销');

    const afterRevokeDownload = await h.app.request(
      `https://download.xizimist.com/d/${created.share.token}`,
      {},
      h.env
    );
    expect(afterRevokeDownload.status).toBe(410);

    // 签发第 2 条链接（TTL 120 秒），先拿一次 302 Presigned URL，再测试过期
    const share2Res = await h.app.request(
      `https://download.xizimist.com/api/files/${created.file.id}/shares`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'X-Owner-Id': 'qq:owner_1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttlSeconds: 120 }),
      },
      h.env
    );
    expect(share2Res.status).toBe(201);
    const share2 = ((await share2Res.json()) as { share: { token: string } }).share;

    const grantRes = await h.app.request(`https://download.xizimist.com/d/${share2.token}`, {}, h.env);
    expect(grantRes.status).toBe(302);
    const presignedUrl = grantRes.headers.get('Location')!;

    // 推进 301 秒：分享链接（120s）和 R2 Presigned URL（300s）全部过期
    h.advanceTimeMs(301_000);

    const expiredShareResp = await h.app.request(
      `https://download.xizimist.com/d/${share2.token}`,
      {},
      h.env
    );
    expect(expiredShareResp.status).toBe(410);

    const expiredR2Resp = await h.r2.handleS3HttpRequest(new Request(presignedUrl));
    expect(expiredR2Resp.status).toBe(403);
  });

  it('5. 严格多租户隔离（用户 A 无法读取、分享、撤销或删除用户 B 的文件）与零 Key 冲突、删除后禁发新链接', async () => {
    const h = createTestDeliveryHarness();
    const bytesA = new TextEncoder().encode('User A content');
    const bytesB = new TextEncoder().encode('User B content with identical filename');

    // 用户 A 与用户 B 上传完全同名且带路径穿越尝试的文件名
    const [resA, resB] = await Promise.all([
      h.app.request(
        'https://download.xizimist.com/api/files',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${h.serviceKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ownerId: 'qq:user_A',
            filename: '../../etc/年度财务预算.xlsx',
            contentBase64: toBase64(bytesA),
          }),
        },
        h.env
      ),
      h.app.request(
        'https://download.xizimist.com/api/files',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${h.serviceKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ownerId: 'qq:user_B',
            filename: '../../etc/年度财务预算.xlsx',
            contentBase64: toBase64(bytesB),
            autoCreateShare: true,
          }),
        },
        h.env
      ),
    ]);

    const dataA = (await resA.json()) as { file: { id: string; filename: string; storageKey: string } };
    const dataB = (await resB.json()) as {
      file: { id: string; filename: string; storageKey: string };
      share: { id: string; token: string };
    };

    // 路径穿越被清洗，且物理 Object Key 完全独立随机隔离
    expect(dataA.file.filename).toBe('年度财务预算.xlsx');
    expect(dataA.file.storageKey).toMatch(/^artifacts\/generated\/2026\/12\/[0-9a-f-]{36}$/);
    expect(dataB.file.storageKey).toMatch(/^artifacts\/generated\/2026\/12\/[0-9a-f-]{36}$/);
    expect(dataA.file.storageKey).not.toBe(dataB.file.storageKey);

    // 用户 A 试图读取、创建分享、撤销分享或删除用户 B 的文件 -> 全部返回 403
    const readCross = await h.app.request(
      `https://download.xizimist.com/api/files/${dataB.file.id}`,
      { headers: { Authorization: `Bearer ${h.serviceKey}`, 'X-Owner-Id': 'qq:user_A' } },
      h.env
    );
    expect(readCross.status).toBe(403);

    const shareCross = await h.app.request(
      `https://download.xizimist.com/api/files/${dataB.file.id}/shares`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${h.serviceKey}`, 'X-Owner-Id': 'qq:user_A' },
      },
      h.env
    );
    expect(shareCross.status).toBe(403);

    const revokeCross = await h.app.request(
      `https://download.xizimist.com/api/shares/${dataB.share.token}/revoke`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${h.serviceKey}`, 'X-Owner-Id': 'qq:user_A' },
      },
      h.env
    );
    expect(revokeCross.status).toBe(403);

    const deleteCross = await h.app.request(
      `https://download.xizimist.com/api/files/${dataB.file.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${h.serviceKey}`, 'X-Owner-Id': 'qq:user_A' },
      },
      h.env
    );
    expect(deleteCross.status).toBe(403);

    // 用户 B 本人删除自己的文件 -> R2 对象被清理、既有分享失效、且禁止继续签发新下载授权
    const deleteOwn = await h.app.request(
      `https://download.xizimist.com/api/files/${dataB.file.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${h.serviceKey}`, 'X-Owner-Id': 'qq:user_B' },
      },
      h.env
    );
    expect(deleteOwn.status).toBe(200);
    expect(h.r2.objects.has(dataB.file.storageKey)).toBe(false);

    const shareAfterDelete = await h.app.request(
      `https://download.xizimist.com/api/files/${dataB.file.id}/shares`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${h.serviceKey}`, 'X-Owner-Id': 'qq:user_B' },
      },
      h.env
    );
    expect(shareAfterDelete.status).toBe(410);
  });

  it('6. D1 数据库迁移脚本与回滚脚本均可干净往返执行', () => {
    const h = createTestDeliveryHarness();
    const rollbackSql = readFileSync(ROLLBACK_0001_PATH, 'utf8');
    const migrateSql = readFileSync(MIGRATION_0001_PATH, 'utf8');

    expect(() => h.d1.sqlite.exec(rollbackSql)).not.toThrow();
    const remaining = h.d1.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all();
    expect(remaining).toHaveLength(0);

    expect(() => h.d1.sqlite.exec(migrateSql)).not.toThrow();
    const recreated = h.d1.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all();
    expect(recreated).toHaveLength(6);
  });
});
