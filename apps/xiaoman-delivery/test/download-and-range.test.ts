import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/utils/crypto';
import { createTestDeliveryHarness } from './test-harness';

function makeDeterministicPayload(sizeBytes: number, headerAscii: string): Uint8Array {
  const out = new Uint8Array(sizeBytes);
  const header = new TextEncoder().encode(headerAscii);
  out.set(header.slice(0, Math.min(header.length, sizeBytes)), 0);
  for (let i = header.length; i < sizeBytes; i++) {
    out[i] = (i * 131 + 17) & 0xff;
  }
  return out;
}

describe('Phase 6 — 7.2 四大格式下载、中文文件名、大文件 Range 206 续传与并发原子计数测试', () => {
  it('1. DOCX / PDF / PPTX / XLSX 四种格式 302 跳转下载、中文 RFC 5987 文件名与 SHA-256 完整性完全一致', async () => {
    const h = createTestDeliveryHarness();

    const cases = [
      {
        filename: 'AI创业商业计划书（2026版）.docx',
        format: 'docx',
        bytes: makeDeterministicPayload(48_512, 'PK\x03\x04-DOCX-OOXML-PAYLOAD'),
      },
      {
        filename: '行业深度研究报告.pdf',
        format: 'pdf',
        bytes: makeDeterministicPayload(65_536, '%PDF-1.7\nXIAOMAN-PDF-PAYLOAD'),
      },
      {
        filename: '种子轮融资路演演示.pptx',
        format: 'pptx',
        bytes: makeDeterministicPayload(92_160, 'PK\x03\x04-PPTX-SLIDES-PAYLOAD'),
      },
      {
        filename: '月度经营数据分析看板.xlsx',
        format: 'xlsx',
        bytes: makeDeterministicPayload(54_200, 'PK\x03\x04-XLSX-WORKBOOK-PAYLOAD'),
      },
    ] as const;

    for (const item of cases) {
      const expectedSha = await sha256Hex(item.bytes);

      const uploadRes = await h.app.request(
        'https://download.xizimist.com/api/files',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.serviceKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            ownerId: 'qq:tester_office',
            filename: item.filename,
            format: item.format,
            sha256: expectedSha,
            contentBase64: Buffer.from(item.bytes).toString('base64'),
            autoCreateShare: { ttlSeconds: 86400, maxDownloads: 5 },
          }),
        },
        h.env
      );
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as {
        file: { id: string; sha256: string; format: string };
        share: { token: string; directDownloadUrl: string };
      };
      expect(uploaded.file.sha256).toBe(expectedSha);

      // 请求 /d/:token：Worker 不代理字节流，而是返回无 body 的 HTTP 302
      const redirectRes = await h.app.request(uploaded.share.directDownloadUrl, {}, h.env);
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.get('Cache-Control')).toContain('no-store');
      expect(redirectRes.headers.get('Referrer-Policy')).toBe('no-referrer');

      const presignedUrl = redirectRes.headers.get('Location')!;
      expect(presignedUrl).toBeTruthy();
      const parsedPresigned = new URL(presignedUrl);
      expect(Number(parsedPresigned.searchParams.get('X-Amz-Expires'))).toBe(300);

      // 模拟浏览器跟随 302 直接向 R2 S3 端点下载文件
      const r2Resp = await h.r2.handleS3HttpRequest(new Request(presignedUrl));
      expect(r2Resp.status).toBe(200);

      // 验证中文文件名 RFC 5987 正确还原
      const cd = r2Resp.headers.get('Content-Disposition') ?? '';
      expect(cd).toContain("filename*=UTF-8''");
      expect(cd).toContain(encodeURIComponent(item.filename).replace(/\(/g, '%28').replace(/\)/g, '%29'));

      const downloadedBytes = new Uint8Array(await r2Resp.arrayBuffer());
      expect(downloadedBytes.byteLength).toBe(item.bytes.byteLength);
      expect(await sha256Hex(downloadedBytes)).toBe(expectedSha);
    }
  });

  it('2. 大文件 (3.5 MB) 302 重定向后多段 Range (206 Partial Content) 断点续传与拼接 SHA-256 校验', async () => {
    const h = createTestDeliveryHarness();
    const totalSize = 3 * 1024 * 1024 + 512 * 1024; // 3.5 MB
    const largePayload = makeDeterministicPayload(totalSize, 'PK\x03\x04-LARGE-PPTX-ARCHIVE');
    const expectedSha = await sha256Hex(largePayload);

    // 使用二进制直传模式登记大文件
    const createRes = await h.app.request(
      'https://download.xizimist.com/api/files',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'Content-Type': 'application/octet-stream',
          'X-Owner-Id': 'qq:large_file_user',
          'X-File-Name': encodeURIComponent('大型AI创业路演完整版.pptx'),
          'X-Content-Sha256': expectedSha,
          'X-Auto-Share': 'true',
        },
        body: largePayload,
      },
      h.env
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      share: { directDownloadUrl: string };
    };

    const redirectRes = await h.app.request(created.share.directDownloadUrl, {}, h.env);
    expect(redirectRes.status).toBe(302);
    const presignedUrl = redirectRes.headers.get('Location')!;

    // 模拟浏览器下载中断后分 3 段发起 HTTP Range 请求直连 R2 Presigned URL
    const ranges: Array<[number, number | null]> = [
      [0, 1048575],
      [1048576, 2621439],
      [2621440, null], // open-ended tail range
    ];

    const chunks: Uint8Array[] = [];
    for (const [start, end] of ranges) {
      const rangeValue = end !== null ? `bytes=${start}-${end}` : `bytes=${start}-`;
      const expectedEnd = end !== null ? end : totalSize - 1;
      const expectedLen = expectedEnd - start + 1;

      const partResp = await h.r2.handleS3HttpRequest(
        new Request(presignedUrl, {
          headers: { Range: rangeValue },
        })
      );

      expect(partResp.status).toBe(206);
      expect(partResp.headers.get('Accept-Ranges')).toBe('bytes');
      expect(partResp.headers.get('Content-Range')).toBe(
        `bytes ${start}-${expectedEnd}/${totalSize}`
      );
      expect(Number(partResp.headers.get('Content-Length'))).toBe(expectedLen);

      const partBytes = new Uint8Array(await partResp.arrayBuffer());
      expect(partBytes.byteLength).toBe(expectedLen);
      chunks.push(partBytes);
    }

    // 越界 Range 请求必须返回 416 Range Not Satisfiable
    const invalidRangeResp = await h.r2.handleS3HttpRequest(
      new Request(presignedUrl, {
        headers: { Range: `bytes=${totalSize + 100}-${totalSize + 500}` },
      })
    );
    expect(invalidRangeResp.status).toBe(416);

    // 拼接三段续传分块并验证完整 SHA-256 100% 匹配
    const reassembled = new Uint8Array(totalSize);
    let offset = 0;
    for (const chunk of chunks) {
      reassembled.set(chunk, offset);
      offset += chunk.byteLength;
    }
    expect(offset).toBe(totalSize);
    expect(await sha256Hex(reassembled)).toBe(expectedSha);
  });

  it('3. 20 路高并发冲击 maxDownloads=3 分享链接，D1 原子条件更新严格只放行 3 次授权', async () => {
    const h = createTestDeliveryHarness();
    const bytes = makeDeterministicPayload(4096, '%PDF-1.7-CONCURRENCY-TEST');

    const createRes = await h.app.request(
      'https://download.xizimist.com/api/files',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ownerId: 'qq:race_tester',
          filename: '限量三份报告.pdf',
          contentBase64: Buffer.from(bytes).toString('base64'),
          autoCreateShare: { ttlSeconds: 3600, maxDownloads: 3 },
        }),
      },
      h.env
    );
    const created = (await createRes.json()) as {
      file: { id: string };
      share: { id: string; directDownloadUrl: string };
    };

    // 同时发出 20 个并发 GET /d/:token 请求
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        h.app.request(
          created.share.directDownloadUrl,
          {
            headers: {
              'CF-Connecting-IP': `10.0.1.${idx + 1}`,
              'User-Agent': 'Mozilla/5.0 Chrome/136.0',
            },
          },
          h.env
        )
      )
    );

    const granted302 = responses.filter((r) => r.status === 302);
    const denied403 = responses.filter((r) => r.status === 403);

    expect(granted302).toHaveLength(3);
    expect(denied403).toHaveLength(17);

    // 校验数据库中 download_count 精确等于 3，且审计表精确记录 3 次 grant_issued 与 17 次 denied_limit
    const detailRes = await h.app.request(
      `https://download.xizimist.com/api/files/${created.file.id}`,
      { headers: { Authorization: `Bearer ${h.adminToken}` } },
      h.env
    );
    const detail = (await detailRes.json()) as {
      shares: Array<{ downloadCount: number }>;
      events: Array<{ eventType: string }>;
    };
    expect(detail.shares[0].downloadCount).toBe(3);
    expect(detail.events.filter((e) => e.eventType === 'grant_issued')).toHaveLength(3);
    expect(detail.events.filter((e) => e.eventType === 'denied_limit')).toHaveLength(17);
  });
});
