import { describe, expect, it } from 'vitest';
import { buildExpirationService } from '../src/index';
import { createTestDeliveryHarness } from './test-harness';

describe('Phase 6 — 7.4 文件 7 天保留期、分享独立有效期与 Cron 失败退避重试测试', () => {
  it('1. 分享链接过期 (24h) 绝不删除或影响底层文件 (7d)，过期前重签分享不延长文件 7 天寿命', async () => {
    const h = createTestDeliveryHarness();
    const t0 = h.getNow();

    const createRes = await h.app.request(
      'https://download.xizimist.com/api/files',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ownerId: 'qq:lifecycle_user',
          filename: '七天保留商业报告.docx',
          contentBase64: Buffer.from('PK\x03\x04-7DAY-RETENTION').toString('base64'),
          autoCreateShare: { ttlSeconds: 86400 }, // 分享链接有效 24h
        }),
      },
      h.env
    );
    const created = (await createRes.json()) as {
      file: { id: string; storageKey: string; expiresAt: number };
      share: { token: string; directDownloadUrl: string };
    };

    // 正式文件默认有效期严格等于 7 天 (604,800,000 ms)
    expect(created.file.expiresAt).toBe(t0 + 7 * 86_400_000);

    // 推进 25 小时：第 1 条分享链接已过期，但文件本身仍剩余近 6 天有效期
    h.advanceTimeMs(25 * 3_600_000);

    const oldShareResp = await h.app.request(created.share.directDownloadUrl, {}, h.env);
    expect(oldShareResp.status).toBe(410);
    expect(await oldShareResp.text()).toContain('下载分享链接已过期');

    // 执行定时清理：绝不能因为分享过期就误删未满 7 天的底层 R2 对象！
    const expirySvc = buildExpirationService(h.env);
    const reportMid = await expirySvc.runCleanup({ now: h.getNow() });
    expect(reportMid.newlyExpiredArtifacts).toBe(0);
    expect(reportMid.deletedObjects).toBe(0);
    expect(h.r2.objects.has(created.file.storageKey)).toBe(true);

    // 重新生成第 2 条分享链接：成功签发，且文件原本的 7 天 expiresAt 保持不变！
    const regenRes = await h.app.request(
      `https://download.xizimist.com/api/files/${created.file.id}/shares`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'X-Owner-Id': 'qq:lifecycle_user',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttlSeconds: 86400 }),
      },
      h.env
    );
    expect(regenRes.status).toBe(201);
    const share2 = ((await regenRes.json()) as { share: { directDownloadUrl: string } }).share;

    const dl2 = await h.app.request(share2.directDownloadUrl, {}, h.env);
    expect(dl2.status).toBe(302);

    const checkFileRes = await h.app.request(
      `https://download.xizimist.com/api/files/${created.file.id}`,
      { headers: { Authorization: `Bearer ${h.adminToken}` } },
      h.env
    );
    const checkFile = ((await checkFileRes.json()) as { file: { expiresAt: number } }).file;
    expect(checkFile.expiresAt).toBe(t0 + 7 * 86_400_000);
  });

  it('2. 满 7 天过期文件禁止签发新授权，Cron 自动清理 R2、支持删除失败退避重试且幂等保数据', async () => {
    const h = createTestDeliveryHarness();

    // 同时创建一个正式交付文件 (7 天) 和一个预览临时文件 (category = 'previews', 24 小时)
    const [formalRes, tempRes] = await Promise.all([
      h.app.request(
        'https://download.xizimist.com/api/files',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${h.serviceKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ownerId: 'qq:cleanup_user',
            filename: '正式交付报表.xlsx',
            category: 'generated',
            contentBase64: Buffer.from('PK\x03\x04-FORMAL-XLSX').toString('base64'),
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
            ownerId: 'qq:cleanup_user',
            filename: 'slide-1-preview.png',
            category: 'previews',
            mimeType: 'image/png',
            contentBase64: Buffer.from('PNG-PREVIEW-TEMP').toString('base64'),
          }),
        },
        h.env
      ),
    ]);

    const formal = ((await formalRes.json()) as { file: { id: string; storageKey: string; createdAt: number; expiresAt: number } }).file;
    const temp = ((await tempRes.json()) as { file: { id: string; storageKey: string; createdAt: number; expiresAt: number } }).file;

    expect(formal.expiresAt - formal.createdAt).toBe(7 * 86_400_000);
    expect(temp.expiresAt - temp.createdAt).toBe(24 * 3_600_000);

    const expirySvc = buildExpirationService(h.env);

    // 推进 24 小时 + 10 分钟（超过 5 分钟宽限期）：临时预览文件应被物理回收，正式文件保持完好
    h.advanceTimeMs(24 * 3_600_000 + 10 * 60_000);
    const report24h = await expirySvc.runCleanup({ now: h.getNow() });
    expect(report24h.newlyExpiredArtifacts).toBe(1);
    expect(report24h.deletedObjects).toBe(1);
    expect(h.r2.objects.has(temp.storageKey)).toBe(false);
    expect(h.r2.objects.has(formal.storageKey)).toBe(true);

    // 推进至第 7 天 + 1 分钟：正式文件已到期（仍在 5 分钟宽限期内），此时立即禁止签发新的下载分享链接！
    h.setNow(formal.expiresAt + 60_000);
    const forbiddenNewShare = await h.app.request(
      `https://download.xizimist.com/api/files/${formal.id}/shares`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${h.serviceKey}`, 'X-Owner-Id': 'qq:cleanup_user' },
      },
      h.env
    );
    expect(forbiddenNewShare.status).toBe(410);

    // 再推进 10 分钟跨过宽限期，并注入 1 次模拟 R2 删除网络故障，验证退避重试状态机！
    h.advanceTimeMs(10 * 60_000);
    h.r2.failNextDeleteCount = 1;

    const failedReport = await expirySvc.runCleanup({ now: h.getNow() });
    expect(failedReport.failedObjects).toBe(1);
    expect(failedReport.deletedObjects).toBe(0);
    expect(h.r2.objects.has(formal.storageKey)).toBe(true);

    const retryRow = h.d1.sqlite
      .prepare('SELECT cleanup_status, cleanup_attempts, next_retry_at FROM storage_objects WHERE object_key = ?')
      .get(formal.storageKey) as { cleanup_status: string; cleanup_attempts: number; next_retry_at: number };
    expect(retryRow.cleanup_status).toBe('retry_wait');
    expect(retryRow.cleanup_attempts).toBe(1);
    expect(retryRow.next_retry_at).toBeGreaterThan(h.getNow());

    // 在退避等待窗口内立即再跑一次清理：应跳过 retry_wait 对象，避免死循环撞击故障节点
    const skippedDuringBackoff = await expirySvc.runCleanup({ now: h.getNow() + 30_000 });
    expect(skippedDuringBackoff.processedObjects).toBe(0);

    // 推进 6 分钟跨过首次 5 分钟退避窗口：重试 R2 删除成功！
    h.advanceTimeMs(6 * 60_000);
    const recoveredReport = await expirySvc.runCleanup({ now: h.getNow() });
    expect(recoveredReport.deletedObjects).toBe(1);
    expect(recoveredReport.failedObjects).toBe(0);
    expect(h.r2.objects.has(formal.storageKey)).toBe(false);

    // 连续重复执行清理：幂等无副作用，且 D1 中的 artifacts 审计记录依然完好保留
    const idempotentReport = await expirySvc.runCleanup({ now: h.getNow() + 60_000 });
    expect(idempotentReport.deletedObjects).toBe(0);
    expect(idempotentReport.newlyExpiredArtifacts).toBe(0);

    const preservedAudit = await h.app.request(
      `https://download.xizimist.com/api/files/${formal.id}`,
      { headers: { Authorization: `Bearer ${h.adminToken}` } },
      h.env
    );
    expect(preservedAudit.status).toBe(200);
    const preservedJson = (await preservedAudit.json()) as { file: { status: string; effectiveStatus: string } };
    expect(preservedJson.file.status).toBe('expired');
    expect(preservedJson.file.effectiveStatus).toBe('expired');
  });
});
