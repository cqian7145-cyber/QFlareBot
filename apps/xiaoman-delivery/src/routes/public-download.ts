import { Hono } from 'hono';
import type {
  DeliveryEnv,
  DeliveryVariables,
  DownloadEventType,
} from '../types';
import type { AuditService } from '../services/audit-service';
import type {
  ShareAvailabilityState,
  ShareInspectionResult,
  ShareService,
} from '../services/share-service';
import { buildRfc5987ContentDisposition } from '../utils/crypto';

export interface PublicDownloadRouterDeps {
  readonly getShareService: (env: DeliveryEnv) => ShareService;
  readonly getAuditService: (env: DeliveryEnv) => AuditService;
  readonly now?: () => number;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatRemainingTime(expiresAt: number, now: number): string {
  const diffMs = expiresAt - now;
  if (diffMs <= 0) return '已到期';
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 60) return `${Math.max(1, totalMinutes)} 分钟后过期`;
  const hours = Math.floor(totalMinutes / 60);
  if (hours < 48) return `${hours} 小时后过期`;
  return `${Math.floor(hours / 24)} 天后过期`;
}

function formatBadgeLabel(format: string): { label: string; accent: string } {
  switch (format.toLowerCase()) {
    case 'docx':
      return { label: 'WORD · DOCX', accent: '#2563eb' };
    case 'pdf':
      return { label: 'PDF · DOCUMENT', accent: '#dc2626' };
    case 'pptx':
      return { label: 'POWERPOINT · PPTX', accent: '#ea580c' };
    case 'xlsx':
      return { label: 'EXCEL · XLSX', accent: '#16a34a' };
    default:
      return { label: `${format.toUpperCase() || 'FILE'}`, accent: '#4f46e5' };
  }
}

function mapRejectionMeta(state: ShareAvailabilityState): {
  httpStatus: 403 | 404 | 410;
  eventType: DownloadEventType;
  code: string;
  title: string;
  description: string;
} {
  switch (state) {
    case 'share_revoked':
      return {
        httpStatus: 410,
        eventType: 'denied_revoked',
        code: 'SHARE_REVOKED',
        title: '分享链接已被撤销',
        description: '该文件的分享授权已被创建者主动撤销，当前入口已停止提供下载。如需获取文件，请在 QQ 中联系小满重新签发。',
      };
    case 'share_expired':
      return {
        httpStatus: 410,
        eventType: 'denied_expired',
        code: 'SHARE_EXPIRED',
        title: '下载分享链接已过期',
        description: '该分享链接已超过有效访问时限。若原始文件仍在 7 天保留期内，您可以在 QQ 对小满说“重新生成下载链接”。',
      };
    case 'file_expired':
      return {
        httpStatus: 410,
        eventType: 'denied_file_unavailable',
        code: 'FILE_EXPIRED',
        title: '文件已超过 7 天保留期',
        description: '小满交付中心正式文件统一保留 7 天，该文件已自动进入过期清理流程，无法继续下载。',
      };
    case 'file_deleted':
      return {
        httpStatus: 410,
        eventType: 'denied_file_unavailable',
        code: 'FILE_DELETED',
        title: '文件已被删除',
        description: '该原始文件已从私有存储库中移除，所有关联下载链接均已失效。',
      };
    case 'download_limit_reached':
      return {
        httpStatus: 403,
        eventType: 'denied_limit',
        code: 'DOWNLOAD_LIMIT_REACHED',
        title: '下载授权次数已达上限',
        description: '该链接允许的最大下载授权次数已用完。如需继续下载，请联系文件所有者或小满重新生成分享链接。',
      };
    case 'file_unavailable':
      return {
        httpStatus: 410,
        eventType: 'denied_file_unavailable',
        code: 'FILE_UNAVAILABLE',
        title: '文件暂不可用',
        description: '文件尚在生成或状态异常，请稍后重试。',
      };
    case 'not_found':
    default:
      return {
        httpStatus: 404,
        eventType: 'denied_not_found',
        code: 'SHARE_NOT_FOUND',
        title: '未找到对应的分享文件',
        description: '请检查下载链接是否被截断或拼写有误。',
      };
  }
}

function setNoCacheSecurityHeaders(headers: Headers): void {
  headers.set('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  headers.set('Pragma', 'no-cache');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  headers.set('X-Content-Type-Options', 'nosniff');
}

function renderShareLandingHtml(
  token: string,
  inspection: ShareInspectionResult,
  now: number
): string {
  const file = inspection.file!;
  const share = inspection.share!;
  const badge = formatBadgeLabel(file.format);
  const safeName = escapeHtml(file.filename);
  const sizeLabel = formatBytes(file.sizeBytes);
  const shareRemaining = formatRemainingTime(share.expiresAt, now);
  const quotaLabel =
    share.maxDownloads !== null
      ? `剩余 ${Math.max(0, share.maxDownloads - share.downloadCount)} / ${share.maxDownloads} 次`
      : '有效期内不限次数';
  const downloadHref = `/d/${encodeURIComponent(token)}`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="no-referrer" />
  <meta name="robots" content="noindex, nofollow, noarchive" />
  <meta property="og:title" content="${safeName} — 小满文件安全交付" />
  <meta property="og:description" content="${escapeHtml(badge.label)} · ${sizeLabel} · ${shareRemaining}" />
  <meta property="og:type" content="website" />
  <title>${safeName} · 小满安全交付中心</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: radial-gradient(circle at top, #0f172a 0%, #020617 100%);
      color: #f8fafc;
    }
    .card {
      width: 100%;
      max-width: 500px;
      background: rgba(15, 23, 42, 0.9);
      border: 1px solid rgba(148, 163, 184, 0.2);
      border-radius: 20px;
      padding: 28px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
    }
    .brand {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      letter-spacing: 0.08em;
      color: #94a3b8;
      margin-bottom: 20px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: ${badge.accent}22;
      color: #f8fafc;
      border: 1px solid ${badge.accent}88;
    }
    h1 {
      font-size: 20px;
      line-height: 1.4;
      word-break: break-all;
      margin: 12px 0 18px;
      color: #ffffff;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
      background: rgba(2, 6, 23, 0.55);
      border: 1px solid rgba(148, 163, 184, 0.14);
      border-radius: 14px;
      padding: 14px;
      margin-bottom: 16px;
    }
    .meta-item span {
      display: block;
      font-size: 11px;
      color: #94a3b8;
      margin-bottom: 4px;
    }
    .meta-item strong {
      font-size: 13px;
      color: #e2e8f0;
    }
    .hash-box {
      background: rgba(2, 6, 23, 0.55);
      border: 1px solid rgba(148, 163, 184, 0.14);
      border-radius: 12px;
      padding: 10px 12px;
      margin-bottom: 22px;
    }
    .hash-box span {
      display: block;
      font-size: 11px;
      color: #94a3b8;
      margin-bottom: 4px;
    }
    .hash-box code {
      display: block;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      color: #cbd5e1;
      word-break: break-all;
    }
    .btn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      padding: 14px 20px;
      border-radius: 12px;
      background: linear-gradient(135deg, #3b82f6 0%, #2563eb 100%);
      color: #ffffff;
      font-weight: 600;
      font-size: 15px;
      text-decoration: none;
      transition: transform 0.12s ease, opacity 0.12s ease;
    }
    .btn:hover { opacity: 0.94; transform: translateY(-1px); }
    .foot {
      margin-top: 16px;
      font-size: 11px;
      color: #64748b;
      text-align: center;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <span>XIAOMAN DELIVERY ENGINE</span>
      <span>Private R2 · SHA-256</span>
    </div>
    <span class="pill">${escapeHtml(badge.label)}</span>
    <h1>${safeName}</h1>
    <section class="meta-grid">
      <div class="meta-item"><span>文件大小</span><strong>${sizeLabel}</strong></div>
      <div class="meta-item"><span>链接有效期</span><strong>${escapeHtml(shareRemaining)}</strong></div>
      <div class="meta-item"><span>下载额度</span><strong>${escapeHtml(quotaLabel)}</strong></div>
      <div class="meta-item"><span>断点续传</span><strong>支持 (HTTP 206)</strong></div>
    </section>
    <section class="hash-box">
      <span>SHA-256 完整性校验值</span>
      <code>${escapeHtml(file.sha256)}</code>
    </section>
    <a class="btn" href="${downloadHref}" rel="nofollow noopener">立即安全下载文件</a>
    <p class="foot">预览此页面不会消耗下载次数 · 点击上方按钮将通过安全网关下载文件（每次 GET 消耗一次授权）</p>
  </main>
</body>
</html>`;
}

function renderStatusErrorHtml(title: string, description: string, code: string, status: number): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="no-referrer" />
  <meta name="robots" content="noindex, nofollow, noarchive" />
  <title>${escapeHtml(title)} · 小满安全交付中心</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: #020617;
      color: #f8fafc;
    }
    .card {
      width: 100%;
      max-width: 460px;
      background: #0f172a;
      border: 1px solid rgba(248, 113, 113, 0.28);
      border-radius: 18px;
      padding: 28px;
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: rgba(239, 68, 68, 0.16);
      color: #fca5a5;
      margin-bottom: 14px;
    }
    h1 { font-size: 20px; margin-bottom: 10px; }
    p { font-size: 14px; line-height: 1.65; color: #94a3b8; }
  </style>
</head>
<body>
  <main class="card">
    <span class="badge">HTTP ${status} · ${escapeHtml(code)}</span>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(description)}</p>
  </main>
</body>
</html>`;
}

export function createPublicDownloadRouter(deps: PublicDownloadRouterDeps): Hono<{
  Bindings: DeliveryEnv;
  Variables: DeliveryVariables;
}> {
  const pub = new Hono<{ Bindings: DeliveryEnv; Variables: DeliveryVariables }>();
  const getNow = deps.now ?? (() => Date.now());

  // 1. Safe Landing & QQ Preview Endpoint (`GET /s/:token` and `HEAD /s/:token`)
  // NEVER increments download_count and NEVER issues an R2 Presigned URL!
  pub.get('/s/:token', async (c) => {
    const now = getNow();
    const token = c.req.param('token');
    const shareSvc = deps.getShareService(c.env);
    const auditSvc = deps.getAuditService(c.env);

    const inspection = await shareSvc.inspectShareByToken(token, now);
    const headers = new Headers();
    setNoCacheSecurityHeaders(headers);

    const wantsJson = (c.req.header('Accept') ?? '').includes('application/json');

    if (inspection.state !== 'available' || !inspection.file || !inspection.share) {
      const meta = mapRejectionMeta(inspection.state);
      await auditSvc.recordEvent({
        shareId: inspection.share?.id,
        fileId: inspection.file?.id,
        eventType: meta.eventType,
        request: c.req.raw,
        httpStatus: meta.httpStatus,
        detail: `landing:${meta.code}`,
        now,
      });

      if (wantsJson) {
        headers.set('Content-Type', 'application/json; charset=utf-8');
        return new Response(
          JSON.stringify({
            ok: false,
            code: meta.code,
            message: meta.title,
            description: meta.description,
          }),
          { status: meta.httpStatus, headers }
        );
      }

      headers.set('Content-Type', 'text/html; charset=utf-8');
      const html = renderStatusErrorHtml(meta.title, meta.description, meta.code, meta.httpStatus);
      return new Response(c.req.method === 'HEAD' ? null : html, {
        status: meta.httpStatus,
        headers,
      });
    }

    await auditSvc.recordEvent({
      shareId: inspection.share.id,
      fileId: inspection.file.id,
      eventType: c.req.method === 'HEAD' ? 'head_probe' : 'page_view',
      request: c.req.raw,
      httpStatus: 200,
      detail: 'landing_ok',
      now,
    });

    if (wantsJson) {
      headers.set('Content-Type', 'application/json; charset=utf-8');
      return new Response(
        JSON.stringify({
          ok: true,
          file: {
            filename: inspection.file.filename,
            format: inspection.file.format,
            mimeType: inspection.file.mimeType,
            sizeBytes: inspection.file.sizeBytes,
            sha256: inspection.file.sha256,
          },
          share: {
            expiresAt: inspection.share.expiresAt,
            maxDownloads: inspection.share.maxDownloads,
            downloadCount: inspection.share.downloadCount,
            remainingDownloads: inspection.share.remainingDownloads,
          },
          downloadPath: `/d/${encodeURIComponent(token)}`,
        }),
        { status: 200, headers }
      );
    }

    headers.set('Content-Type', 'text/html; charset=utf-8');
    const html = renderShareLandingHtml(token, inspection, now);
    return new Response(c.req.method === 'HEAD' ? null : html, {
      status: 200,
      headers,
    });
  });

  // 2. Authorized Download Grant Endpoint (`GET /d/:token` and `HEAD /d/:token`)
  // CRITICAL (from hono-base.ts:347-355 audit): Hono routes HEAD requests into GET handlers
  // while keeping `c.req.method === 'HEAD'`. We MUST handle HEAD explicitly here so HEAD
  // neither increments `download_count` nor redirects a HEAD request to a GET-signed R2 URL!
  pub.get('/d/:token', async (c) => {
    const now = getNow();
    const token = c.req.param('token');
    const shareSvc = deps.getShareService(c.env);
    const auditSvc = deps.getAuditService(c.env);
    const headers = new Headers();
    setNoCacheSecurityHeaders(headers);

    const inspection = await shareSvc.inspectShareByToken(token, now);
    const reject = async (state: ShareAvailabilityState) => {
      const meta = mapRejectionMeta(state);
      await auditSvc.recordEvent({ shareId: inspection.share?.id, fileId: inspection.file?.id,
        eventType: meta.eventType, request: c.req.raw, httpStatus: meta.httpStatus, detail: meta.code, now });
      headers.set('Content-Type', 'text/html; charset=utf-8');
      return new Response(c.req.method === 'HEAD' ? null : renderStatusErrorHtml(meta.title, meta.description, meta.code, meta.httpStatus), { status: meta.httpStatus, headers });
    };
    if (inspection.state !== 'available' || !inspection.file || !inspection.share) return reject(inspection.state);
    const file = inspection.file;
    const share = inspection.share;
    const storageFailure = async () => {
      await auditSvc.recordEvent({ shareId: share.id, fileId: file.id, eventType: 'denied_file_unavailable',
        request: c.req.raw, httpStatus: 503, detail: 'native_storage_read_failed', now });
      headers.set('Content-Type', 'text/html; charset=utf-8');
      return new Response(c.req.method === 'HEAD' ? null : renderStatusErrorHtml('文件暂不可用', '存储读取失败，请稍后重试。', 'STORAGE_ERROR', 503), { status: 503, headers });
    };
    const headOnly = c.req.method === 'HEAD';
    const rawRange = headOnly || c.req.header('If-Range') ? undefined : c.req.header('Range');
    let range: { offset: number; length: number } | undefined;
    if (rawRange) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rawRange);
      const size = file.sizeBytes;
      const first = match?.[1] ? Number(match[1]) : undefined;
      const last = match?.[2] ? Number(match[2]) : undefined;
      if (match && size > 0 && (first === undefined || Number.isSafeInteger(first)) && (last === undefined || Number.isSafeInteger(last))) {
        if (first === undefined && last !== undefined && last > 0) range = { offset: Math.max(0, size-last), length: Math.min(size,last) };
        else if (first !== undefined && first < size && (last === undefined || last >= first)) range = { offset: first, length: Math.min(size-1,last ?? size-1)-first+1 };
      }
      if (!range) {
        headers.set('Content-Range', `bytes */${size}`);
        return new Response(null, { status: 416, headers });
      }
    }
    let object: R2Object | R2ObjectBody | null;
    try {
      object = headOnly ? await c.env.ARTIFACTS_BUCKET.head(file.storageKey)
        : await c.env.ARTIFACTS_BUCKET.get(file.storageKey, range ? { range } : undefined);
    } catch { return storageFailure(); }
    if (!object || object.size !== file.sizeBytes || (!headOnly && !('body' in object))) {
      if (object && 'body' in object) await (object as R2ObjectBody).body.cancel();
      return storageFailure();
    }
    const body = headOnly ? null : (object as R2ObjectBody).body;
    if (!headOnly) {
      let outcome;
      try {
        outcome = await shareSvc.acquireDownloadGrantByToken(token, { now: getNow(), native: true, expectedStorageKey: file.storageKey });
      } catch (error) { await body?.cancel(); throw error; }
      if (!outcome.ok) { await body?.cancel(); return reject(outcome.inspection.state); }
      if (outcome.data.file.storageKey !== file.storageKey) { await body?.cancel(); return storageFailure(); }
    }
    headers.set('Content-Type', file.mimeType);
    headers.set('Content-Disposition', buildRfc5987ContentDisposition(file.filename, 'attachment'));
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Content-Length', String(range?.length ?? file.sizeBytes));
    if (range) headers.set('Content-Range', `bytes ${range.offset}-${range.offset+range.length-1}/${file.sizeBytes}`);
    const status = range ? 206 : 200;
    await auditSvc.recordEvent({ shareId: share.id, fileId: file.id,
      eventType: headOnly ? 'head_probe' : 'grant_issued', request: c.req.raw, httpStatus: status,
      detail: headOnly ? 'native_head_ok' : 'native_response_started', now });
    return new Response(body, { status, headers });
  });

  return pub;
}
