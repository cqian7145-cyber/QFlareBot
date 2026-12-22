import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/utils/crypto';
import { createTestDeliveryHarness } from './test-harness';

describe('Phase 6 — 7.3 QQ 链接预览防扫描、多终端下载与小满文件中心 Dashboard 测试', () => {
  it('1. QQ 链接安全扫描与预览爬虫多次抓取 GET /s/:token 及 HEAD /d/:token 均零次数消耗', async () => {
    const h = createTestDeliveryHarness();
    const docBytes = new TextEncoder().encode('PK\x03\x04-QQ-PREVIEW-SAFE-DOCX');

    // 创建严格限下载 1 次 (maxDownloads = 1) 的分享链接
    const res = await h.app.request(
      'https://download.xizimist.com/api/files',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ownerId: 'qq:296448888',
          filename: 'AI商业分析终版.docx',
          sourceChannel: 'qq_group',
          taskId: 'run_qq_group_01',
          contentBase64: Buffer.from(docBytes).toString('base64'),
          autoCreateShare: { ttlSeconds: 86400, maxDownloads: 1 },
        }),
      },
      h.env
    );
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      file: { id: string };
      share: { token: string; sharePageUrl: string; directDownloadUrl: string };
    };

    // 模拟 QQ 群聊与私聊 URL 预览机器人连续发起 5 次 GET /s/:token、2 次 HEAD /s/:token、3 次 HEAD /d/:token
    for (let i = 0; i < 5; i++) {
      const scanLanding = await h.app.request(
        created.share.sharePageUrl,
        { headers: { 'User-Agent': 'Mozilla/5.0 QQUrlPreview/2.0 TencentTraveler' } },
        h.env
      );
      expect(scanLanding.status).toBe(200);
      const html = await scanLanding.text();
      expect(html).toContain('AI商业分析终版.docx');
      expect(html).toContain('og:title');
    }

    for (let i = 0; i < 2; i++) {
      const headLanding = await h.app.request(
        created.share.sharePageUrl,
        { method: 'HEAD', headers: { 'User-Agent': 'QQUrlPreview/2.0' } },
        h.env
      );
      expect(headLanding.status).toBe(200);
    }

    for (let i = 0; i < 3; i++) {
      const headDownload = await h.app.request(
        created.share.directDownloadUrl,
        { method: 'HEAD', headers: { 'User-Agent': 'QQUrlPreview/2.0' } },
        h.env
      );
      expect(headDownload.status).toBe(200);
      expect(headDownload.headers.get('Content-Length')).toBe(String(docBytes.byteLength));
      expect(headDownload.headers.get('Accept-Ranges')).toBe('bytes');
    }

    // 核验 download_count 仍然严格为 0！
    const statusBeforeClick = await h.app.request(
      `https://download.xizimist.com/api/shares/${created.share.token}`,
      {
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'X-Owner-Id': 'qq:296448888',
        },
      },
      h.env
    );
    expect(statusBeforeClick.status).toBe(200);
    const statusJson = (await statusBeforeClick.json()) as {
      share: { downloadCount: number; remainingDownloads: number };
    };
    expect(statusJson.share.downloadCount).toBe(0);
    expect(statusJson.share.remainingDownloads).toBe(1);

    // 真实用户在手机 QQ 内点击下载按钮 -> 成功拿到唯一的 1 次 302 授权并完成下载！
    const realUserClick = await h.app.request(
      created.share.directDownloadUrl,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 MQQBrowser/14.5 Mobile QQ/9.1.25',
        },
      },
      h.env
    );
    expect(realUserClick.status).toBe(302);
    const r2Resp = await h.r2.handleS3HttpRequest(new Request(realUserClick.headers.get('Location')!));
    expect(r2Resp.status).toBe(200);
    expect(await sha256Hex(new Uint8Array(await r2Resp.arrayBuffer()))).toBe(await sha256Hex(docBytes));

    // 第 2 次再点击下载时，由于 maxDownloads=1 已用完，展示合理中文超限提示
    const secondClick = await h.app.request(created.share.directDownloadUrl, {}, h.env);
    expect(secondClick.status).toBe(403);
    expect(await secondClick.text()).toContain('下载授权次数已达上限');
  });

  it('2. Windows QQ、手机 QQ 与桌面浏览器三端均能正常访问详情页并完成下载，过期/撤销展示友好提示', async () => {
    const h = createTestDeliveryHarness();
    const xlsxBytes = new TextEncoder().encode('PK\x03\x04-MULTI-CLIENT-XLSX-DATA');
    const expectedSha = await sha256Hex(xlsxBytes);

    const createRes = await h.app.request(
      'https://download.xizimist.com/api/files',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ownerId: 'qq:multi_client',
          filename: '季度财务模型.xlsx',
          sourceChannel: 'qq_c2c',
          contentBase64: Buffer.from(xlsxBytes).toString('base64'),
          autoCreateShare: { ttlSeconds: 3600, maxDownloads: 10 },
        }),
      },
      h.env
    );
    const created = (await createRes.json()) as {
      file: { id: string };
      share: { id: string; sharePageUrl: string; directDownloadUrl: string };
    };

    const userAgents = [
      {
        name: 'Windows QQ',
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) PCQQ/9.9.16 Chrome/122.0',
        expectedHint: 'qq_windows',
      },
      {
        name: 'Mobile QQ (iOS/Android)',
        ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Mobile MQQBrowser QQ/9.1.20',
        expectedHint: 'qq_mobile',
      },
      {
        name: 'Desktop Browser',
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/136.0 Safari/537.36',
        expectedHint: 'browser',
      },
    ];

    for (const client of userAgents) {
      const landing = await h.app.request(
        created.share.sharePageUrl,
        { headers: { 'User-Agent': client.ua } },
        h.env
      );
      expect(landing.status).toBe(200);

      const grant = await h.app.request(
        created.share.directDownloadUrl,
        { headers: { 'User-Agent': client.ua } },
        h.env
      );
      expect(grant.status).toBe(302);

      const dl = await h.r2.handleS3HttpRequest(
        new Request(grant.headers.get('Location')!, { headers: { 'User-Agent': client.ua } })
      );
      expect(dl.status).toBe(200);
      expect(await sha256Hex(new Uint8Array(await dl.arrayBuffer()))).toBe(expectedSha);
    }

    // 在 Dashboard 按 shareId 撤销该链接（无需持有明文 token）
    const revokeById = await h.app.request(
      `https://download.xizimist.com/api/shares/id/${created.share.id}/revoke`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${h.adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'dashboard_revoke_test' }),
      },
      h.env
    );
    expect(revokeById.status).toBe(200);

    // 手机 QQ 再次打开分享链接时获得清晰的中文撤销提示页
    const revokedPage = await h.app.request(
      created.share.sharePageUrl,
      { headers: { 'User-Agent': userAgents[1].ua } },
      h.env
    );
    expect(revokedPage.status).toBe(410);
    const revokedHtml = await revokedPage.text();
    expect(revokedHtml).toContain('分享链接已被撤销');
  });

  it('3. 小满文件中心 Dashboard UI、总览统计、多维筛选、新版本上传与有效期管理完整闭环', async () => {
    const h = createTestDeliveryHarness();

    // 1. 访问 /dashboard 获取响应式 File Center HTML
    const uiResp = await h.app.request('https://download.xizimist.com/dashboard', {}, h.env);
    expect(uiResp.status).toBe(200);
    const uiHtml = await uiResp.text();
    expect(uiHtml).toContain('XIAOMAN FILE CENTER');
    expect(uiHtml).toContain('Private R2 · D1 Metadata · SHA-256');

    // 2. 通过 Multipart FormData (模拟文件中心网页上传) 上传文件并创建分享
    const form = new FormData();
    form.append(
      'file',
      new Blob([new TextEncoder().encode('%PDF-1.7-DASHBOARD-V1')], { type: 'application/pdf' }),
      '经营分析报告.pdf'
    );
    form.append(
      'metadata',
      JSON.stringify({
        ownerId: 'qq:exec_user',
        sourceChannel: 'dashboard',
        taskId: 'task_fin_2026',
        autoCreateShare: { ttlSeconds: 86400 },
      })
    );

    const upResp = await h.app.request(
      'https://download.xizimist.com/api/files',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${h.adminToken}` },
        body: form,
      },
      h.env
    );
    expect(upResp.status).toBe(201);
    const uploaded = (await upResp.json()) as { file: { id: string; expiresAt: number } };

    // 3. 追加 v2 新版本
    const v2Resp = await h.app.request(
      `https://download.xizimist.com/api/files/${uploaded.file.id}/versions`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contentBase64: Buffer.from('%PDF-1.7-DASHBOARD-V2-REVISED').toString('base64'),
          changeSummary: '更新 Q4 营收预测表',
        }),
      },
      h.env
    );
    expect(v2Resp.status).toBe(201);
    const v2Json = (await v2Resp.json()) as { file: { currentVersion: number } };
    expect(v2Json.file.currentVersion).toBe(2);

    // 4. 延长文件有效期 +24h
    const patchResp = await h.app.request(
      `https://download.xizimist.com/api/files/${uploaded.file.id}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${h.adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ extendSeconds: 86400 }),
      },
      h.env
    );
    expect(patchResp.status).toBe(200);
    const patched = (await patchResp.json()) as { file: { expiresAt: number } };
    expect(patched.file.expiresAt).toBe(uploaded.file.expiresAt + 86_400_000);

    // 5. 测试 /api/overview 与 /api/files 多维筛选（按 format=pdf + status=sharing + search=经营分析）
    const ovResp = await h.app.request(
      'https://download.xizimist.com/api/overview',
      { headers: { Authorization: `Bearer ${h.adminToken}` } },
      h.env
    );
    const ov = ((await ovResp.json()) as {
      overview: { totalFiles: number; activeFiles: number; activeShares: number };
    }).overview;
    expect(ov.totalFiles).toBe(1);
    expect(ov.activeFiles).toBe(1);
    expect(ov.activeShares).toBe(1);

    const filterResp = await h.app.request(
      `https://download.xizimist.com/api/files?format=pdf&status=sharing&search=${encodeURIComponent('经营分析')}&taskId=task_fin_2026`,
      { headers: { Authorization: `Bearer ${h.adminToken}` } },
      h.env
    );
    const filtered = (await filterResp.json()) as { total: number; items: Array<{ id: string }> };
    expect(filtered.total).toBe(1);
    expect(filtered.items[0].id).toBe(uploaded.file.id);
  });
});
