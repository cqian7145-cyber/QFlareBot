import {
  DeliveryAppError,
  type ArtifactFormat,
  type FileShareRecord,
  type IssuedShareResult,
  type PublicShareView,
} from '../types';
import type { PresignedDownloadGrant, StorageAdapter } from '../storage/storage-adapter';
import { generateEntityId } from '../utils/crypto';
import type { TokenService } from './token-service';

export const DEFAULT_SHARE_TTL_SECONDS = 86400; // 24 hours
export const MAX_SHARE_TTL_SECONDS = 30 * 86400;

export interface CreateShareOptions {
  readonly fileId: string;
  readonly actorOwnerId: string | null;
  readonly isAdmin: boolean;
  readonly ttlSeconds?: number;
  readonly maxDownloads?: number | null;
  readonly revokeExisting?: boolean;
  readonly now?: number;
}

export type ShareAvailabilityState =
  | 'available'
  | 'not_found'
  | 'share_revoked'
  | 'share_expired'
  | 'download_limit_reached'
  | 'file_deleted'
  | 'file_expired'
  | 'file_unavailable';

export interface ShareInspectionResult {
  readonly state: ShareAvailabilityState;
  readonly share: PublicShareView | null;
  readonly file: {
    readonly id: string;
    readonly ownerId: string;
    readonly filename: string;
    readonly format: ArtifactFormat;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly storageKey: string;
    readonly status: string;
    readonly createdAt: number;
    readonly expiresAt: number;
  } | null;
}

export interface DownloadGrantResult {
  readonly grant?: PresignedDownloadGrant;
  readonly share: PublicShareView;
  readonly file: NonNullable<ShareInspectionResult['file']>;
}

interface JoinedShareFileRow {
  share_id: string;
  file_id: string;
  share_owner_id: string;
  token_hash: string;
  token_prefix: string;
  share_expires_at: number;
  max_downloads: number | null;
  download_count: number;
  revoked_at: number | null;
  revoke_reason: string | null;
  last_accessed_at: number | null;
  share_created_at: number;
  share_updated_at: number;

  file_owner_id: string;
  filename: string;
  format: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  storage_key: string;
  file_status: string;
  file_created_at: number;
  file_expires_at: number;
  file_deleted_at: number | null;
}

export function toPublicShareView(
  share: Pick<
    FileShareRecord,
    | 'id'
    | 'fileId'
    | 'tokenPrefix'
    | 'expiresAt'
    | 'maxDownloads'
    | 'downloadCount'
    | 'revokedAt'
    | 'revokeReason'
    | 'lastAccessedAt'
    | 'createdAt'
  >,
  fileIsActive: boolean,
  now: number
): PublicShareView {
  const remainingDownloads =
    share.maxDownloads !== null ? Math.max(0, share.maxDownloads - share.downloadCount) : null;
  const withinLimit = share.maxDownloads === null || share.downloadCount < share.maxDownloads;
  const isActive =
    fileIsActive && share.revokedAt === null && share.expiresAt > now && withinLimit;

  return {
    id: share.id,
    fileId: share.fileId,
    tokenPrefix: share.tokenPrefix,
    expiresAt: share.expiresAt,
    maxDownloads: share.maxDownloads,
    downloadCount: share.downloadCount,
    remainingDownloads,
    revokedAt: share.revokedAt,
    revokeReason: share.revokeReason,
    lastAccessedAt: share.lastAccessedAt,
    createdAt: share.createdAt,
    isActive,
  };
}

export class ShareService {
  constructor(
    private readonly db: D1Database,
    private readonly tokenService: TokenService,
    private readonly storageAdapter: StorageAdapter,
    private readonly defaultShareTtlSeconds = DEFAULT_SHARE_TTL_SECONDS
  ) {}

  async createShare(options: CreateShareOptions): Promise<IssuedShareResult> {
    const now = options.now ?? Date.now();

    const fileRow = await this.db
      .prepare(`SELECT id, owner_id, status, expires_at, deleted_at FROM artifacts WHERE id = ?1`)
      .bind(options.fileId)
      .first<{
        id: string;
        owner_id: string;
        status: string;
        expires_at: number;
        deleted_at: number | null;
      }>();

    if (!fileRow) {
      throw new DeliveryAppError(404, 'FILE_NOT_FOUND', '目标文件不存在');
    }

    if (!options.isAdmin && options.actorOwnerId !== fileRow.owner_id) {
      throw new DeliveryAppError(403, 'FORBIDDEN_OWNER', '无权为他人文件创建分享链接');
    }

    if (fileRow.status === 'deleted' || fileRow.deleted_at !== null) {
      throw new DeliveryAppError(410, 'FILE_DELETED', '文件已被删除，无法签发新的下载授权');
    }

    if (fileRow.status === 'expired' || Number(fileRow.expires_at) <= now) {
      throw new DeliveryAppError(410, 'FILE_EXPIRED', '文件已超过保留有效期，无法签发新的下载授权');
    }

    if (fileRow.status !== 'active') {
      throw new DeliveryAppError(409, 'FILE_UNAVAILABLE', '文件当前尚未就绪，暂不能创建分享链接');
    }

    const ttlSeconds =
      typeof options.ttlSeconds === 'number' && Number.isFinite(options.ttlSeconds)
        ? Math.min(MAX_SHARE_TTL_SECONDS, Math.max(60, Math.floor(options.ttlSeconds)))
        : this.defaultShareTtlSeconds;

    if (
      options.maxDownloads !== undefined &&
      options.maxDownloads !== null &&
      (!Number.isInteger(options.maxDownloads) || options.maxDownloads < 1)
    ) {
      throw new DeliveryAppError(400, 'BAD_REQUEST', 'maxDownloads 必须为正整数或 null');
    }

    // Share lifetime is an independent concept from file lifetime:
    // creating a share NEVER mutates or extends artifacts.expires_at.
    const shareExpiresAt = now + ttlSeconds * 1000;
    const shareId = generateEntityId('shr');
    const issued = await this.tokenService.issueShareToken();
    const maxDownloads = options.maxDownloads ?? null;

    const statements: D1PreparedStatement[] = [];
    if (options.revokeExisting) {
      statements.push(
        this.db
          .prepare(
            `UPDATE file_shares
             SET revoked_at = ?1, revoke_reason = 'regenerated', updated_at = ?1
             WHERE file_id = ?2 AND revoked_at IS NULL`
          )
          .bind(now, fileRow.id)
      );
    }

    statements.push(
      this.db
        .prepare(
          `INSERT INTO file_shares (
            id, file_id, owner_id, token_hash, token_prefix,
            expires_at, max_downloads, download_count, created_at, updated_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?8)`
        )
        .bind(
          shareId,
          fileRow.id,
          fileRow.owner_id,
          issued.tokenHash,
          issued.tokenPrefix,
          shareExpiresAt,
          maxDownloads,
          now
        )
    );

    await this.db.batch(statements);

    return {
      id: shareId,
      fileId: fileRow.id,
      token: issued.token,
      tokenPrefix: issued.tokenPrefix,
      sharePageUrl: issued.sharePageUrl,
      directDownloadUrl: issued.directDownloadUrl,
      expiresAt: shareExpiresAt,
      maxDownloads,
      downloadCount: 0,
      remainingDownloads: maxDownloads,
      revokedAt: null,
      revokeReason: null,
      lastAccessedAt: null,
      createdAt: now,
      isActive: true,
    };
  }

  private async findJoinedByTokenHash(tokenHash: string): Promise<JoinedShareFileRow | null> {
    return this.db
      .prepare(
        `SELECT
           fs.id AS share_id,
           fs.file_id AS file_id,
           fs.owner_id AS share_owner_id,
           fs.token_hash AS token_hash,
           fs.token_prefix AS token_prefix,
           fs.expires_at AS share_expires_at,
           fs.max_downloads AS max_downloads,
           fs.download_count AS download_count,
           fs.revoked_at AS revoked_at,
           fs.revoke_reason AS revoke_reason,
           fs.last_accessed_at AS last_accessed_at,
           fs.created_at AS share_created_at,
           fs.updated_at AS share_updated_at,
           a.owner_id AS file_owner_id,
           a.filename AS filename,
           a.format AS format,
           a.mime_type AS mime_type,
           a.size_bytes AS size_bytes,
           a.sha256 AS sha256,
           a.storage_key AS storage_key,
           a.status AS file_status,
           a.created_at AS file_created_at,
           a.expires_at AS file_expires_at,
           a.deleted_at AS file_deleted_at
         FROM file_shares fs
         INNER JOIN artifacts a ON a.id = fs.file_id
         WHERE fs.token_hash = ?1`
      )
      .bind(tokenHash)
      .first<JoinedShareFileRow>();
  }

  private evaluateJoinedRow(row: JoinedShareFileRow | null, now: number): ShareInspectionResult {
    if (!row) {
      return { state: 'not_found', share: null, file: null };
    }

    const file = {
      id: row.file_id,
      ownerId: row.file_owner_id,
      filename: row.filename,
      format: row.format as ArtifactFormat,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      storageKey: row.storage_key,
      status: row.file_status,
      createdAt: Number(row.file_created_at),
      expiresAt: Number(row.file_expires_at),
    };

    const fileDeleted = row.file_status === 'deleted' || row.file_deleted_at !== null;
    const fileExpired = row.file_status === 'expired' || Number(row.file_expires_at) <= now;
    const fileActive = row.file_status === 'active' && !fileDeleted && !fileExpired;

    const shareView = toPublicShareView(
      {
        id: row.share_id,
        fileId: row.file_id,
        tokenPrefix: row.token_prefix,
        expiresAt: Number(row.share_expires_at),
        maxDownloads:
          row.max_downloads !== null && row.max_downloads !== undefined ? Number(row.max_downloads) : null,
        downloadCount: Number(row.download_count),
        revokedAt: row.revoked_at !== null && row.revoked_at !== undefined ? Number(row.revoked_at) : null,
        revokeReason: row.revoke_reason ?? null,
        lastAccessedAt:
          row.last_accessed_at !== null && row.last_accessed_at !== undefined
            ? Number(row.last_accessed_at)
            : null,
        createdAt: Number(row.share_created_at),
      },
      fileActive,
      now
    );

    if (fileDeleted) {
      return { state: 'file_deleted', share: shareView, file };
    }
    if (fileExpired) {
      return { state: 'file_expired', share: shareView, file };
    }
    if (row.file_status !== 'active') {
      return { state: 'file_unavailable', share: shareView, file };
    }
    if (shareView.revokedAt !== null) {
      return { state: 'share_revoked', share: shareView, file };
    }
    if (shareView.expiresAt <= now) {
      return { state: 'share_expired', share: shareView, file };
    }
    if (shareView.maxDownloads !== null && shareView.downloadCount >= shareView.maxDownloads) {
      return { state: 'download_limit_reached', share: shareView, file };
    }

    return { state: 'available', share: shareView, file };
  }

  /**
   * Read-only inspection used by `GET /s/:token`, `HEAD /d/:token`, and `GET /api/shares/:token`.
   * NEVER consumes `download_count`!
   */
  async inspectShareByToken(token: string, now = Date.now()): Promise<ShareInspectionResult> {
    if (!this.tokenService.validateFormat(token)) {
      return { state: 'not_found', share: null, file: null };
    }
    const tokenHash = await this.tokenService.hashToken(token);
    const row = await this.findJoinedByTokenHash(tokenHash);
    return this.evaluateJoinedRow(row, now);
  }

  /**
   * Atomically validates share & file constraints, increments `download_count` via a single
   * conditional D1 UPDATE (preventing concurrent TOCTOU races), and issues a short-lived
   * 60-300s R2 S3 Presigned GET URL.
   */
  async acquireDownloadGrantByToken(
    token: string,
    options?: { now?: number; presignTtlSeconds?: number; native?: boolean; expectedStorageKey?: string }
  ): Promise<{ ok: true; data: DownloadGrantResult } | { ok: false; inspection: ShareInspectionResult }> {
    const now = options?.now ?? Date.now();
    if (!this.tokenService.validateFormat(token)) {
      return { ok: false, inspection: { state: 'not_found', share: null, file: null } };
    }

    const tokenHash = await this.tokenService.hashToken(token);

    // Single atomic conditional UPDATE in SQLite / Cloudflare D1:
    const updateRes = await this.db
      .prepare(
        `UPDATE file_shares
         SET download_count = download_count + 1,
             last_accessed_at = ?1,
             updated_at = ?1
         WHERE token_hash = ?2
           AND revoked_at IS NULL
           AND expires_at > ?1
           AND (max_downloads IS NULL OR download_count < max_downloads)
           AND EXISTS (
             SELECT 1 FROM artifacts a
             WHERE a.id = file_shares.file_id
               AND a.status = 'active'
               AND a.deleted_at IS NULL
               AND a.expires_at > ?1
               AND (?3 IS NULL OR a.storage_key = ?3)
           )`
      )
      .bind(now, tokenHash, options?.expectedStorageKey ?? null)
      .run();

    const changed = Number(updateRes.meta?.changes ?? 0);
    const row = await this.findJoinedByTokenHash(tokenHash);

    if (changed !== 1 || !row) {
      const inspection = this.evaluateJoinedRow(row, now);
      // If a race hit the exact maxDownloads limit right before our UPDATE, state is 'download_limit_reached'
      return {
        ok: false,
        inspection:
          inspection.state === 'available'
            ? { ...inspection, state: 'download_limit_reached' }
            : inspection,
      };
    }

    const evaluated = this.evaluateJoinedRow(row, now);
    const file = evaluated.file!;
    const share = toPublicShareView(
      {
        id: row.share_id,
        fileId: row.file_id,
        tokenPrefix: row.token_prefix,
        expiresAt: Number(row.share_expires_at),
        maxDownloads:
          row.max_downloads !== null && row.max_downloads !== undefined ? Number(row.max_downloads) : null,
        downloadCount: Number(row.download_count),
        revokedAt: null,
        revokeReason: null,
        lastAccessedAt: now,
        createdAt: Number(row.share_created_at),
      },
      true,
      now
    );

    const grant = options?.native ? undefined : await this.storageAdapter.createPresignedDownloadUrl({
      objectKey: file.storageKey,
      filename: file.filename,
      mimeType: file.mimeType,
      ttlSeconds: options?.presignTtlSeconds,
      disposition: 'attachment',
      now: new Date(now),
    });

    return {
      ok: true,
      data: {
        grant,
        share,
        file,
      },
    };
  }

  async revokeShareByToken(
    token: string,
    actor: { ownerId: string | null; isAdmin: boolean },
    reason = 'manual_revoke',
    now = Date.now()
  ): Promise<PublicShareView> {
    if (!this.tokenService.validateFormat(token)) {
      throw new DeliveryAppError(404, 'SHARE_NOT_FOUND', '分享链接不存在');
    }
    const tokenHash = await this.tokenService.hashToken(token);
    const row = await this.findJoinedByTokenHash(tokenHash);
    if (!row) {
      throw new DeliveryAppError(404, 'SHARE_NOT_FOUND', '分享链接不存在');
    }

    if (!actor.isAdmin && actor.ownerId !== row.file_owner_id) {
      throw new DeliveryAppError(403, 'FORBIDDEN_OWNER', '无权撤销他人的分享链接');
    }

    const revokedAt = row.revoked_at !== null ? Number(row.revoked_at) : now;
    if (row.revoked_at === null) {
      await this.db
        .prepare(
          `UPDATE file_shares
           SET revoked_at = ?1, revoke_reason = ?2, updated_at = ?1
           WHERE id = ?3 AND revoked_at IS NULL`
        )
        .bind(now, reason, row.share_id)
        .run();
    }

    return toPublicShareView(
      {
        id: row.share_id,
        fileId: row.file_id,
        tokenPrefix: row.token_prefix,
        expiresAt: Number(row.share_expires_at),
        maxDownloads:
          row.max_downloads !== null && row.max_downloads !== undefined ? Number(row.max_downloads) : null,
        downloadCount: Number(row.download_count),
        revokedAt,
        revokeReason: row.revoke_reason ?? reason,
        lastAccessedAt:
          row.last_accessed_at !== null && row.last_accessed_at !== undefined
            ? Number(row.last_accessed_at)
            : null,
        createdAt: Number(row.share_created_at),
      },
      false,
      now
    );
  }

  async revokeShareById(
    shareId: string,
    actor: { ownerId: string | null; isAdmin: boolean },
    reason = 'dashboard_revoke',
    now = Date.now()
  ): Promise<PublicShareView> {
    const row = await this.db
      .prepare(`SELECT * FROM file_shares WHERE id = ?1`)
      .bind(shareId)
      .first<{
        id: string;
        file_id: string;
        owner_id: string;
        token_prefix: string;
        expires_at: number;
        max_downloads: number | null;
        download_count: number;
        revoked_at: number | null;
        revoke_reason: string | null;
        last_accessed_at: number | null;
        created_at: number;
      }>();

    if (!row) {
      throw new DeliveryAppError(404, 'SHARE_NOT_FOUND', '分享记录不存在');
    }

    if (!actor.isAdmin && actor.ownerId !== row.owner_id) {
      throw new DeliveryAppError(403, 'FORBIDDEN_OWNER', '无权撤销他人的分享记录');
    }

    const revokedAt = row.revoked_at !== null ? Number(row.revoked_at) : now;
    if (row.revoked_at === null) {
      await this.db
        .prepare(
          `UPDATE file_shares
           SET revoked_at = ?1, revoke_reason = ?2, updated_at = ?1
           WHERE id = ?3 AND revoked_at IS NULL`
        )
        .bind(now, reason, row.id)
        .run();
    }

    return toPublicShareView(
      {
        id: row.id,
        fileId: row.file_id,
        tokenPrefix: row.token_prefix,
        expiresAt: Number(row.expires_at),
        maxDownloads:
          row.max_downloads !== null && row.max_downloads !== undefined ? Number(row.max_downloads) : null,
        downloadCount: Number(row.download_count),
        revokedAt,
        revokeReason: row.revoke_reason ?? reason,
        lastAccessedAt:
          row.last_accessed_at !== null && row.last_accessed_at !== undefined
            ? Number(row.last_accessed_at)
            : null,
        createdAt: Number(row.created_at),
      },
      false,
      now
    );
  }
}
