import { Hono } from 'hono';
import {
  DeliveryAppError,
  type ArtifactFormat,
  type ArtifactStatus,
  type AuthPrincipal,
  type DeliveryEnv,
  type DeliveryVariables,
  type StorageCategory,
} from '../types';
import type { FileRepository } from '../repositories/file-repository';
import type { ExpirationService } from '../services/expiration-service';
import type { ShareService } from '../services/share-service';
import type { StorageAdapter } from '../storage/storage-adapter';
import {
  decodeBase64ToBytes,
  normalizeFormatAndMime,
  sanitizeFilename,
} from '../utils/crypto';

export const DEFAULT_FORMAL_FILE_TTL_SECONDS = 7 * 86400; // 7 days (604,800s)
export const DEFAULT_TEMP_FILE_TTL_SECONDS = 24 * 3600;   // 24 hours (86,400s)
export const MAX_UPLOAD_SIZE_BYTES = 100 * 1024 * 1024;   // 100 MB single-request guard

export interface ApiRouterDeps {
  readonly getStorageAdapter: (env: DeliveryEnv) => StorageAdapter;
  readonly getFileRepository: (env: DeliveryEnv) => FileRepository;
  readonly getShareService: (env: DeliveryEnv) => ShareService;
  readonly getExpirationService: (env: DeliveryEnv) => ExpirationService;
  readonly now?: () => number;
}

interface ParsedFileIngestPayload {
  readonly ownerId: string;
  readonly filename: string;
  readonly format: ArtifactFormat;
  readonly mimeType: string;
  readonly category: StorageCategory;
  readonly bytes: Uint8Array;
  readonly expectedSha256?: string;
  readonly conversationId?: string | null;
  readonly taskId?: string | null;
  readonly sourceChannel?: string;
  readonly ttlSeconds?: number;
  readonly autoCreateShare?: {
    readonly ttlSeconds?: number;
    readonly maxDownloads?: number | null;
  } | null;
}

function resolveEffectiveOwner(principal: AuthPrincipal, payloadOwnerId?: string | null): string {
  const candidate = payloadOwnerId?.trim() || principal.ownerId;
  if (!candidate) {
    throw new DeliveryAppError(400, 'BAD_REQUEST', '必须指定文件归属人 ownerId（请求体或 X-Owner-Id 头）');
  }
  if (principal.role !== 'admin' && principal.ownerId && principal.ownerId !== candidate) {
    throw new DeliveryAppError(403, 'FORBIDDEN_OWNER', '不允许跨用户伪造 ownerId 创建文件');
  }
  return candidate;
}

function assertCanAccessOwner(principal: AuthPrincipal, resourceOwnerId: string): void {
  if (principal.role === 'admin') return;
  if (!principal.ownerId || principal.ownerId !== resourceOwnerId) {
    throw new DeliveryAppError(403, 'FORBIDDEN_OWNER', '无权访问或操作其他用户的文件资产');
  }
}

function parseCategory(raw?: string | null): StorageCategory {
  if (!raw) return 'generated';
  if (raw === 'generated' || raw === 'user-uploads' || raw === 'previews' || raw === 'exports') {
    return raw;
  }
  throw new DeliveryAppError(400, 'BAD_REQUEST', `非法的存储分类 category: ${raw}`);
}

async function parseIngestRequest(
  req: Request,
  principal: AuthPrincipal
): Promise<ParsedFileIngestPayload> {
  const contentType = (req.headers.get('Content-Type') ?? '').toLowerCase();

  if (contentType.includes('application/json')) {
    const body = (await req.json().catch(() => {
      throw new DeliveryAppError(400, 'BAD_REQUEST', 'JSON 请求体格式非法');
    })) as Record<string, unknown>;

    if (typeof body.filename !== 'string' || !body.filename.trim()) {
      throw new DeliveryAppError(400, 'BAD_REQUEST', '缺少有效的 filename 字段');
    }
    if (typeof body.contentBase64 !== 'string') {
      throw new DeliveryAppError(400, 'BAD_REQUEST', '缺少有效的 contentBase64 字段');
    }

    const filename = sanitizeFilename(body.filename);
    const bytes = decodeBase64ToBytes(body.contentBase64);
    if (bytes.byteLength === 0) {
      throw new DeliveryAppError(400, 'BAD_REQUEST', '文件内容不能为空 (0 字节)');
    }
    if (bytes.byteLength > MAX_UPLOAD_SIZE_BYTES) {
      throw new DeliveryAppError(413, 'BAD_REQUEST', '单次上传文件体积超出限制');
    }

    const { format, mimeType } = normalizeFormatAndMime(
      filename,
      typeof body.format === 'string' ? body.format : undefined,
      typeof body.mimeType === 'string' ? body.mimeType : undefined
    );
    const category = parseCategory(typeof body.category === 'string' ? body.category : undefined);
    const ownerId = resolveEffectiveOwner(
      principal,
      typeof body.ownerId === 'string' ? body.ownerId : null
    );

    const autoShareRaw = body.autoCreateShare;
    let autoCreateShare: ParsedFileIngestPayload['autoCreateShare'] = null;
    if (autoShareRaw === true) {
      autoCreateShare = {};
    } else if (autoShareRaw && typeof autoShareRaw === 'object') {
      const s = autoShareRaw as Record<string, unknown>;
      autoCreateShare = {
        ttlSeconds: typeof s.ttlSeconds === 'number' ? s.ttlSeconds : undefined,
        maxDownloads:
          typeof s.maxDownloads === 'number'
            ? s.maxDownloads
            : s.maxDownloads === null
              ? null
              : undefined,
      };
    }

    return {
      ownerId,
      filename,
      format,
      mimeType,
      category,
      bytes,
      expectedSha256: typeof body.sha256 === 'string' ? body.sha256 : undefined,
      conversationId: typeof body.conversationId === 'string' ? body.conversationId : null,
      taskId: typeof body.taskId === 'string' ? body.taskId : null,
      sourceChannel: typeof body.sourceChannel === 'string' ? body.sourceChannel : 'api',
      ttlSeconds: typeof body.ttlSeconds === 'number' ? body.ttlSeconds : undefined,
      autoCreateShare,
    };
  }

  if (contentType.includes('multipart/form-data')) {
    const form = await req.formData().catch(() => {
      throw new DeliveryAppError(400, 'BAD_REQUEST', 'Multipart 表单解析失败');
    });
    const filePart = form.get('file') as unknown;
    if (
      !filePart ||
      typeof filePart !== 'object' ||
      typeof (filePart as { arrayBuffer?: unknown }).arrayBuffer !== 'function'
    ) {
      throw new DeliveryAppError(400, 'BAD_REQUEST', 'Multipart 表单缺少 file 文件字段');
    }
    const blobLike = filePart as Blob & { name?: string; type?: string };

    const metaRaw = form.get('metadata');
    const meta =
      typeof metaRaw === 'string' && metaRaw.trim()
        ? (JSON.parse(metaRaw) as Record<string, unknown>)
        : {};

    const rawFilename =
      (typeof meta.filename === 'string' && meta.filename) || blobLike.name || 'artifact.bin';
    const filename = sanitizeFilename(rawFilename);
    const bytes = new Uint8Array(await blobLike.arrayBuffer());
    if (bytes.byteLength === 0) {
      throw new DeliveryAppError(400, 'BAD_REQUEST', '上传文件内容不能为空');
    }
    if (bytes.byteLength > MAX_UPLOAD_SIZE_BYTES) {
      throw new DeliveryAppError(413, 'BAD_REQUEST', '上传文件体积超出限制');
    }

    const { format, mimeType } = normalizeFormatAndMime(
      filename,
      typeof meta.format === 'string' ? meta.format : undefined,
      (typeof meta.mimeType === 'string' ? meta.mimeType : undefined) || blobLike.type
    );
    const category = parseCategory(typeof meta.category === 'string' ? meta.category : undefined);
    const ownerId = resolveEffectiveOwner(
      principal,
      typeof meta.ownerId === 'string' ? meta.ownerId : (form.get('ownerId') as string | null)
    );

    const autoShareRaw = meta.autoCreateShare;
    let autoCreateShare: ParsedFileIngestPayload['autoCreateShare'] = null;
    if (autoShareRaw === true) {
      autoCreateShare = {};
    } else if (autoShareRaw && typeof autoShareRaw === 'object') {
      const s = autoShareRaw as Record<string, unknown>;
      autoCreateShare = {
        ttlSeconds: typeof s.ttlSeconds === 'number' ? s.ttlSeconds : undefined,
        maxDownloads:
          typeof s.maxDownloads === 'number' ? s.maxDownloads : s.maxDownloads === null ? null : undefined,
      };
    }

    return {
      ownerId,
      filename,
      format,
      mimeType,
      category,
      bytes,
      expectedSha256:
        typeof meta.sha256 === 'string'
          ? meta.sha256
          : ((form.get('sha256') as string | null) ?? undefined),
      conversationId: typeof meta.conversationId === 'string' ? meta.conversationId : null,
      taskId: typeof meta.taskId === 'string' ? meta.taskId : null,
      sourceChannel: typeof meta.sourceChannel === 'string' ? meta.sourceChannel : 'dashboard',
      ttlSeconds: typeof meta.ttlSeconds === 'number' ? meta.ttlSeconds : undefined,
      autoCreateShare,
    };
  }

  // Raw binary stream mode (application/octet-stream)
  const rawNameHeader = req.headers.get('X-File-Name');
  if (!rawNameHeader) {
    throw new DeliveryAppError(
      400,
      'BAD_REQUEST',
      '二进制上传必须提供 X-File-Name 请求头，或使用 application/json / multipart/form-data'
    );
  }
  const filename = sanitizeFilename(decodeURIComponent(rawNameHeader));
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength === 0) {
    throw new DeliveryAppError(400, 'BAD_REQUEST', '文件内容不能为空');
  }
  if (bytes.byteLength > MAX_UPLOAD_SIZE_BYTES) {
    throw new DeliveryAppError(413, 'BAD_REQUEST', '上传文件体积超出限制');
  }

  const { format, mimeType } = normalizeFormatAndMime(filename, undefined, contentType);
  const category = parseCategory(req.headers.get('X-Storage-Category'));
  const ownerId = resolveEffectiveOwner(principal, req.headers.get('X-Owner-Id'));

  return {
    ownerId,
    filename,
    format,
    mimeType,
    category,
    bytes,
    expectedSha256: req.headers.get('X-Content-Sha256') ?? undefined,
    conversationId: req.headers.get('X-Conversation-Id'),
    taskId: req.headers.get('X-Task-Id'),
    sourceChannel: req.headers.get('X-Source-Channel') ?? 'api',
    autoCreateShare: req.headers.get('X-Auto-Share') === 'true' ? {} : null,
  };
}

export function createApiRouter(deps: ApiRouterDeps): Hono<{
  Bindings: DeliveryEnv;
  Variables: DeliveryVariables;
}> {
  const api = new Hono<{ Bindings: DeliveryEnv; Variables: DeliveryVariables }>();
  const getNow = deps.now ?? (() => Date.now());

  api.get('/health', (c) => {
    return c.json({
      ok: true,
      service: 'xiaoman-delivery-engine',
      version: '1.0.0',
      timestamp: getNow(),
    });
  });

  api.get('/overview', async (c) => {
    const principal = c.get('principal');
    const repo = deps.getFileRepository(c.env);
    const ownerFilter =
      principal.role === 'admin'
        ? c.req.query('ownerId')?.trim() || undefined
        : principal.ownerId ?? '__unscoped__';
    const stats = await repo.getOverviewStats(ownerFilter, getNow());
    return c.json({
      ok: true,
      requestId: c.get('requestId'),
      overview: stats,
    });
  });

  api.post('/files', async (c) => {
    const now = getNow();
    const principal = c.get('principal');
    const payload = await parseIngestRequest(c.req.raw, principal);

    const defaultFormalTtl =
      Number.parseInt(c.env.DEFAULT_FILE_TTL_SECONDS ?? '', 10) || DEFAULT_FORMAL_FILE_TTL_SECONDS;
    const defaultTempTtl =
      Number.parseInt(c.env.TEMP_FILE_TTL_SECONDS ?? '', 10) || DEFAULT_TEMP_FILE_TTL_SECONDS;

    const baseDefaultTtl = payload.category === 'previews' ? defaultTempTtl : defaultFormalTtl;
    const effectiveTtlSeconds =
      typeof payload.ttlSeconds === 'number' && payload.ttlSeconds >= 60
        ? Math.floor(payload.ttlSeconds)
        : baseDefaultTtl;

    const expiresAt = now + effectiveTtlSeconds * 1000;
    const storage = deps.getStorageAdapter(c.env);
    const repo = deps.getFileRepository(c.env);

    // Step 1: Write binary to private R2 and verify SHA-256 integrity
    const receipt = await storage.putObject({
      category: payload.category,
      body: payload.bytes,
      mimeType: payload.mimeType,
      expectedSha256: payload.expectedSha256,
      now: new Date(now),
    });

    // Step 2: Persist D1 metadata atomically; compensate by deleting R2 object if D1 fails
    let artifact;
    try {
      artifact = await repo.createArtifactWithStorage({
        ownerId: payload.ownerId,
        conversationId: payload.conversationId,
        taskId: payload.taskId,
        sourceChannel: payload.sourceChannel,
        filename: payload.filename,
        format: payload.format,
        mimeType: payload.mimeType,
        storageReceipt: receipt,
        createdAt: now,
        expiresAt,
      });
    } catch (err) {
      await storage.deleteObject(receipt.objectKey).catch(() => {});
      throw new DeliveryAppError(500, 'INTERNAL_ERROR', '登记文件元数据失败，已回滚物理存储对象', {
        expose: false,
        cause: err,
      });
    }

    let share = null;
    if (payload.autoCreateShare) {
      const shareSvc = deps.getShareService(c.env);
      share = await shareSvc.createShare({
        fileId: artifact.id,
        actorOwnerId: payload.ownerId,
        isAdmin: true,
        ttlSeconds: payload.autoCreateShare.ttlSeconds,
        maxDownloads: payload.autoCreateShare.maxDownloads,
        now,
      });
    }

    return c.json(
      {
        ok: true,
        requestId: c.get('requestId'),
        file: artifact,
        ...(share ? { share } : {}),
      },
      201
    );
  });

  api.get('/files', async (c) => {
    const now = getNow();
    const principal = c.get('principal');
    const repo = deps.getFileRepository(c.env);

    const ownerId =
      principal.role === 'admin'
        ? c.req.query('ownerId')?.trim() || undefined
        : principal.ownerId ?? '__unscoped__';

    const statusParam = c.req.query('status') as ArtifactStatus | 'sharing' | undefined;
    const formatParam = c.req.query('format') as ArtifactFormat | undefined;
    const minSize = c.req.query('minSize') ? Number(c.req.query('minSize')) : undefined;
    const maxSize = c.req.query('maxSize') ? Number(c.req.query('maxSize')) : undefined;
    const createdAfter = c.req.query('createdAfter') ? Number(c.req.query('createdAfter')) : undefined;
    const createdBefore = c.req.query('createdBefore') ? Number(c.req.query('createdBefore')) : undefined;
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 25;
    const offset = c.req.query('offset') ? Number(c.req.query('offset')) : 0;
    const sortBy = c.req.query('sortBy') as 'created_at' | 'size_bytes' | 'expires_at' | undefined;
    const sortOrder = c.req.query('sortOrder') as 'asc' | 'desc' | undefined;

    const list = await repo.listArtifacts(
      {
        ownerId,
        status: statusParam || undefined,
        format: formatParam || undefined,
        sourceChannel: c.req.query('sourceChannel')?.trim() || undefined,
        taskId: c.req.query('taskId')?.trim() || undefined,
        search: c.req.query('search')?.trim() || undefined,
        minSize: Number.isFinite(minSize) ? minSize : undefined,
        maxSize: Number.isFinite(maxSize) ? maxSize : undefined,
        createdAfter: Number.isFinite(createdAfter) ? createdAfter : undefined,
        createdBefore: Number.isFinite(createdBefore) ? createdBefore : undefined,
        sortBy,
        sortOrder,
        limit,
        offset,
      },
      now
    );

    return c.json({
      ok: true,
      requestId: c.get('requestId'),
      ...list,
    });
  });

  api.get('/files/:id', async (c) => {
    const now = getNow();
    const principal = c.get('principal');
    const repo = deps.getFileRepository(c.env);
    const fileId = c.req.param('id');

    const file = await repo.getArtifactById(fileId, now);
    if (!file) {
      throw new DeliveryAppError(404, 'FILE_NOT_FOUND', '文件记录不存在');
    }
    assertCanAccessOwner(principal, file.ownerId);

    const [versions, rawShares, events] = await Promise.all([
      repo.listArtifactVersions(file.id),
      repo.listSharesForFile(file.id),
      repo.listDownloadEventsForFile(file.id, 50),
    ]);

    const fileIsActive = file.effectiveStatus === 'active';
    const shares = rawShares.map((s) => ({
      id: s.id,
      fileId: s.fileId,
      tokenPrefix: s.tokenPrefix,
      expiresAt: s.expiresAt,
      maxDownloads: s.maxDownloads,
      downloadCount: s.downloadCount,
      remainingDownloads:
        s.maxDownloads !== null ? Math.max(0, s.maxDownloads - s.downloadCount) : null,
      revokedAt: s.revokedAt,
      revokeReason: s.revokeReason,
      lastAccessedAt: s.lastAccessedAt,
      createdAt: s.createdAt,
      isActive:
        fileIsActive &&
        s.revokedAt === null &&
        s.expiresAt > now &&
        (s.maxDownloads === null || s.downloadCount < s.maxDownloads),
    }));

    return c.json({
      ok: true,
      requestId: c.get('requestId'),
      file,
      versions,
      shares,
      events,
    });
  });

  api.patch('/files/:id', async (c) => {
    const now = getNow();
    const principal = c.get('principal');
    const repo = deps.getFileRepository(c.env);
    const fileId = c.req.param('id');

    const file = await repo.getArtifactById(fileId, now);
    if (!file) {
      throw new DeliveryAppError(404, 'FILE_NOT_FOUND', '文件记录不存在');
    }
    assertCanAccessOwner(principal, file.ownerId);

    if (file.status === 'deleted') {
      throw new DeliveryAppError(410, 'FILE_DELETED', '已删除的文件不支持修改有效期');
    }

    const body = (await c.req.json().catch(() => {
      throw new DeliveryAppError(400, 'BAD_REQUEST', 'JSON 请求体格式非法');
    })) as { expiresAt?: number; extendSeconds?: number };

    let targetExpiresAt: number;
    if (typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)) {
      targetExpiresAt = Math.floor(body.expiresAt);
    } else if (typeof body.extendSeconds === 'number' && Number.isFinite(body.extendSeconds)) {
      const base = Math.max(now, file.expiresAt);
      targetExpiresAt = base + Math.floor(body.extendSeconds) * 1000;
    } else {
      throw new DeliveryAppError(400, 'BAD_REQUEST', '必须提供 expiresAt 或 extendSeconds');
    }

    const updated = await repo.updateArtifactExpiresAt(file.id, targetExpiresAt, now);
    return c.json({
      ok: true,
      requestId: c.get('requestId'),
      file: updated,
    });
  });

  api.post('/files/:id/versions', async (c) => {
    const now = getNow();
    const principal = c.get('principal');
    const repo = deps.getFileRepository(c.env);
    const storage = deps.getStorageAdapter(c.env);
    const fileId = c.req.param('id');

    const existing = await repo.getArtifactById(fileId, now);
    if (!existing) {
      throw new DeliveryAppError(404, 'FILE_NOT_FOUND', '目标文件不存在');
    }
    assertCanAccessOwner(principal, existing.ownerId);
    if (existing.effectiveStatus !== 'active') {
      throw new DeliveryAppError(410, 'FILE_UNAVAILABLE', '文件已过期或已删除，无法追加新版本');
    }

    const body = (await c.req.json().catch(() => {
      throw new DeliveryAppError(400, 'BAD_REQUEST', 'JSON 请求体格式非法');
    })) as { contentBase64?: string; sha256?: string; changeSummary?: string };

    if (typeof body.contentBase64 !== 'string') {
      throw new DeliveryAppError(400, 'BAD_REQUEST', '缺少有效的 contentBase64 字段');
    }
    const bytes = decodeBase64ToBytes(body.contentBase64);
    if (bytes.byteLength === 0) {
      throw new DeliveryAppError(400, 'BAD_REQUEST', '新版本文件内容不能为空');
    }

    const receipt = await storage.putObject({
      category: 'generated',
      body: bytes,
      mimeType: existing.mimeType,
      expectedSha256: body.sha256,
      now: new Date(now),
    });

    try {
      const result = await repo.addArtifactVersion({
        artifactId: existing.id,
        storageReceipt: receipt,
        changeSummary: body.changeSummary,
        now,
      });
      return c.json(
        {
          ok: true,
          requestId: c.get('requestId'),
          file: result.artifact,
          version: result.version,
        },
        201
      );
    } catch (err) {
      await storage.deleteObject(receipt.objectKey).catch(() => {});
      throw err;
    }
  });

  api.delete('/files/:id', async (c) => {
    const now = getNow();
    const principal = c.get('principal');
    const repo = deps.getFileRepository(c.env);
    const storage = deps.getStorageAdapter(c.env);
    const fileId = c.req.param('id');

    const file = await repo.getArtifactById(fileId, now);
    if (!file) {
      throw new DeliveryAppError(404, 'FILE_NOT_FOUND', '文件记录不存在');
    }
    assertCanAccessOwner(principal, file.ownerId);

    const storageKeys = await repo.markArtifactDeleted(file.id, now, 'file_deleted');

    // Immediately attempt physical R2 deletion; if transient network error occurs,
    // storage_objects stays in `pending_delete`/`retry_wait` for Cron ExpirationService retry.
    let physicallyDeleted = 0;
    for (const key of storageKeys) {
      try {
        await storage.deleteObject(key);
        await c.env.DELIVERY_DB.prepare(
          `UPDATE storage_objects
           SET cleanup_status = 'deleted', deleted_at = ?1, last_cleanup_error = NULL
           WHERE object_key = ?2`
        )
          .bind(now, key)
          .run();
        physicallyDeleted++;
      } catch (err) {
        const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
        await c.env.DELIVERY_DB.prepare(
          `UPDATE storage_objects
           SET cleanup_status = 'retry_wait',
               cleanup_attempts = cleanup_attempts + 1,
               next_retry_at = ?1,
               last_cleanup_error = ?2
           WHERE object_key = ?3`
        )
          .bind(now + 5 * 60_000, msg, key)
          .run();
      }
    }

    return c.json({
      ok: true,
      requestId: c.get('requestId'),
      deleted: true,
      fileId: file.id,
      physicallyDeletedObjects: physicallyDeleted,
      totalObjectsQueued: storageKeys.length,
    });
  });

  api.post('/files/:id/shares', async (c) => {
    const now = getNow();
    const principal = c.get('principal');
    const shareSvc = deps.getShareService(c.env);
    const fileId = c.req.param('id');

    const body = (await c.req.json().catch(() => ({}))) as {
      ttlSeconds?: number;
      maxDownloads?: number | null;
      revokeExisting?: boolean;
    };

    const share = await shareSvc.createShare({
      fileId,
      actorOwnerId: principal.ownerId,
      isAdmin: principal.role === 'admin',
      ttlSeconds: body.ttlSeconds,
      maxDownloads: body.maxDownloads,
      revokeExisting: Boolean(body.revokeExisting),
      now,
    });

    return c.json(
      {
        ok: true,
        requestId: c.get('requestId'),
        share,
      },
      201
    );
  });

  api.get('/shares/:token', async (c) => {
    const now = getNow();
    const shareSvc = deps.getShareService(c.env);
    const token = c.req.param('token');

    const inspection = await shareSvc.inspectShareByToken(token, now);
    if (inspection.state === 'not_found' || !inspection.share || !inspection.file) {
      throw new DeliveryAppError(404, 'SHARE_NOT_FOUND', '分享链接不存在');
    }

    const principal = c.get('principal');
    assertCanAccessOwner(principal, inspection.file.ownerId);

    return c.json({
      ok: true,
      requestId: c.get('requestId'),
      state: inspection.state,
      share: inspection.share,
      file: {
        id: inspection.file.id,
        filename: inspection.file.filename,
        format: inspection.file.format,
        mimeType: inspection.file.mimeType,
        sizeBytes: inspection.file.sizeBytes,
        sha256: inspection.file.sha256,
        status: inspection.file.status,
        expiresAt: inspection.file.expiresAt,
      },
    });
  });

  api.post('/shares/:token/revoke', async (c) => {
    const now = getNow();
    const principal = c.get('principal');
    const shareSvc = deps.getShareService(c.env);
    const token = c.req.param('token');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };

    const share = await shareSvc.revokeShareByToken(
      token,
      { ownerId: principal.ownerId, isAdmin: principal.role === 'admin' },
      body.reason ?? 'api_revoke',
      now
    );

    return c.json({
      ok: true,
      requestId: c.get('requestId'),
      share,
    });
  });

  api.post('/shares/id/:shareId/revoke', async (c) => {
    const now = getNow();
    const principal = c.get('principal');
    const shareSvc = deps.getShareService(c.env);
    const shareId = c.req.param('shareId');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };

    const share = await shareSvc.revokeShareById(
      shareId,
      { ownerId: principal.ownerId, isAdmin: principal.role === 'admin' },
      body.reason ?? 'dashboard_revoke',
      now
    );

    return c.json({
      ok: true,
      requestId: c.get('requestId'),
      share,
    });
  });

  api.post('/maintenance/cleanup', async (c) => {
    const principal = c.get('principal');
    if (principal.role !== 'admin') {
      throw new DeliveryAppError(403, 'FORBIDDEN_OWNER', '仅系统管理员可执行全局过期清理任务');
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      graceMs?: number;
      batchLimit?: number;
    };
    const expirySvc = deps.getExpirationService(c.env);
    const report = await expirySvc.runCleanup({
      now: getNow(),
      graceMs: typeof body.graceMs === 'number' ? body.graceMs : undefined,
      batchLimit: typeof body.batchLimit === 'number' ? body.batchLimit : undefined,
    });

    return c.json({
      ok: true,
      requestId: c.get('requestId'),
      report,
    });
  });

  return api;
}
