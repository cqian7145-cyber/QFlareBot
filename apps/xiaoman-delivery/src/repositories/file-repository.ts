import type {
  ArtifactFormat,
  ArtifactJobRecord,
  ArtifactListQuery,
  ArtifactRecord,
  ArtifactStatus,
  ArtifactVersionRecord,
  CleanupStatus,
  DownloadEventRecord,
  FileShareRecord,
  OverviewStats,
  StorageCategory,
  StorageObjectRecord,
} from '../types';
import type { StoredObjectReceipt } from '../storage/storage-adapter';
import { generateEntityId } from '../utils/crypto';

interface RawArtifactRow {
  id: string;
  owner_id: string;
  conversation_id: string | null;
  task_id: string | null;
  source_channel: string;
  filename: string;
  format: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  storage_key: string;
  current_version: number;
  status: string;
  created_at: number;
  updated_at: number;
  expires_at: number;
  deleted_at: number | null;
  active_share_count?: number;
  total_downloads?: number;
}

export interface CreateArtifactInput {
  readonly id?: string;
  readonly ownerId: string;
  readonly conversationId?: string | null;
  readonly taskId?: string | null;
  readonly sourceChannel?: string;
  readonly filename: string;
  readonly format: ArtifactFormat;
  readonly mimeType: string;
  readonly storageReceipt: StoredObjectReceipt;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly changeSummary?: string;
}

export interface CreateArtifactVersionInput {
  readonly artifactId: string;
  readonly storageReceipt: StoredObjectReceipt;
  readonly changeSummary?: string;
  readonly now: number;
}

function computeEffectiveStatus(status: ArtifactStatus, expiresAt: number, now: number): ArtifactStatus {
  if (status === 'deleted') return 'deleted';
  if (status === 'expired' || expiresAt <= now) return 'expired';
  return status;
}

function mapArtifactRow(row: RawArtifactRow, now: number): ArtifactRecord {
  const rawStatus = row.status as ArtifactStatus;
  return {
    id: row.id,
    ownerId: row.owner_id,
    conversationId: row.conversation_id ?? null,
    taskId: row.task_id ?? null,
    sourceChannel: row.source_channel,
    filename: row.filename,
    format: row.format as ArtifactFormat,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    storageKey: row.storage_key,
    currentVersion: Number(row.current_version),
    status: rawStatus,
    effectiveStatus: computeEffectiveStatus(rawStatus, Number(row.expires_at), now),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt: Number(row.expires_at),
    deletedAt: row.deleted_at !== null && row.deleted_at !== undefined ? Number(row.deleted_at) : null,
    ...(row.active_share_count !== undefined ? { activeShareCount: Number(row.active_share_count) } : {}),
    ...(row.total_downloads !== undefined ? { totalDownloads: Number(row.total_downloads) } : {}),
  };
}

export class FileRepository {
  constructor(private readonly db: D1Database) {}

  async createArtifactWithStorage(input: CreateArtifactInput): Promise<ArtifactRecord> {
    const artifactId = input.id ?? generateEntityId('fil');
    const versionId = generateEntityId('ver');
    const jobId = generateEntityId('job');
    const receipt = input.storageReceipt;
    const sourceChannel = input.sourceChannel ?? 'api';

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO storage_objects (
            object_key, bucket, category, size_bytes, sha256, mime_type, r2_etag,
            ref_count, cleanup_status, cleanup_attempts, next_retry_at, created_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, 'active', 0, 0, ?8)`
        )
        .bind(
          receipt.objectKey,
          receipt.bucket,
          receipt.category,
          receipt.sizeBytes,
          receipt.sha256,
          receipt.mimeType,
          receipt.etag,
          input.createdAt
        ),

      this.db
        .prepare(
          `INSERT INTO artifacts (
            id, owner_id, conversation_id, task_id, source_channel, filename, format,
            mime_type, size_bytes, sha256, storage_key, current_version, status,
            created_at, updated_at, expires_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1, 'active', ?12, ?12, ?13)`
        )
        .bind(
          artifactId,
          input.ownerId,
          input.conversationId ?? null,
          input.taskId ?? null,
          sourceChannel,
          input.filename,
          input.format,
          input.mimeType,
          receipt.sizeBytes,
          receipt.sha256,
          receipt.objectKey,
          input.createdAt,
          input.expiresAt
        ),

      this.db
        .prepare(
          `INSERT INTO artifact_versions (
            id, artifact_id, version, storage_key, size_bytes, sha256, change_summary, created_at
          ) VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, ?7)`
        )
        .bind(
          versionId,
          artifactId,
          receipt.objectKey,
          receipt.sizeBytes,
          receipt.sha256,
          input.changeSummary ?? 'Initial version',
          input.createdAt
        ),

      this.db
        .prepare(
          `INSERT INTO artifact_jobs (
            id, owner_id, artifact_id, operation, status, metrics_json, started_at, completed_at
          ) VALUES (?1, ?2, ?3, 'ingest', 'succeeded', ?4, ?5, ?5)`
        )
        .bind(
          jobId,
          input.ownerId,
          artifactId,
          JSON.stringify({ sizeBytes: receipt.sizeBytes, category: receipt.category }),
          input.createdAt
        ),
    ]);

    const created = await this.getArtifactById(artifactId, input.createdAt);
    if (!created) {
      throw new Error(`Failed to load newly created artifact ${artifactId}`);
    }
    return created;
  }

  async addArtifactVersion(input: CreateArtifactVersionInput): Promise<{
    artifact: ArtifactRecord;
    version: ArtifactVersionRecord;
  }> {
    const existing = await this.getArtifactById(input.artifactId, input.now);
    if (!existing) {
      throw new Error('Artifact not found');
    }

    const nextVersion = existing.currentVersion + 1;
    const versionId = generateEntityId('ver');
    const receipt = input.storageReceipt;

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO storage_objects (
            object_key, bucket, category, size_bytes, sha256, mime_type, r2_etag,
            ref_count, cleanup_status, cleanup_attempts, next_retry_at, created_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, 'active', 0, 0, ?8)`
        )
        .bind(
          receipt.objectKey,
          receipt.bucket,
          receipt.category,
          receipt.sizeBytes,
          receipt.sha256,
          receipt.mimeType,
          receipt.etag,
          input.now
        ),

      this.db
        .prepare(
          `INSERT INTO artifact_versions (
            id, artifact_id, version, storage_key, size_bytes, sha256, change_summary, created_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
        )
        .bind(
          versionId,
          existing.id,
          nextVersion,
          receipt.objectKey,
          receipt.sizeBytes,
          receipt.sha256,
          input.changeSummary ?? `Version ${nextVersion}`,
          input.now
        ),

      this.db
        .prepare(
          `UPDATE artifacts
           SET storage_key = ?1,
               size_bytes = ?2,
               sha256 = ?3,
               mime_type = ?4,
               current_version = ?5,
               updated_at = ?6
           WHERE id = ?7`
        )
        .bind(
          receipt.objectKey,
          receipt.sizeBytes,
          receipt.sha256,
          receipt.mimeType,
          nextVersion,
          input.now,
          existing.id
        ),
    ]);

    const updated = await this.getArtifactById(existing.id, input.now);
    return {
      artifact: updated!,
      version: {
        id: versionId,
        artifactId: existing.id,
        version: nextVersion,
        storageKey: receipt.objectKey,
        sizeBytes: receipt.sizeBytes,
        sha256: receipt.sha256,
        changeSummary: input.changeSummary ?? `Version ${nextVersion}`,
        createdAt: input.now,
      },
    };
  }

  async getArtifactById(id: string, now = Date.now()): Promise<ArtifactRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT
           a.*,
           (SELECT COUNT(*) FROM file_shares fs
            WHERE fs.file_id = a.id AND fs.revoked_at IS NULL AND fs.expires_at > ?2
              AND (fs.max_downloads IS NULL OR fs.download_count < fs.max_downloads)
           ) AS active_share_count,
           (SELECT COALESCE(SUM(fs2.download_count), 0) FROM file_shares fs2
            WHERE fs2.file_id = a.id
           ) AS total_downloads
         FROM artifacts a
         WHERE a.id = ?1`
      )
      .bind(id, now)
      .first<RawArtifactRow>();

    return row ? mapArtifactRow(row, now) : null;
  }

  async listArtifactVersions(artifactId: string): Promise<ArtifactVersionRecord[]> {
    const res = await this.db
      .prepare(
        `SELECT id, artifact_id, version, storage_key, size_bytes, sha256, change_summary, created_at
         FROM artifact_versions
         WHERE artifact_id = ?1
         ORDER BY version DESC`
      )
      .bind(artifactId)
      .all<{
        id: string;
        artifact_id: string;
        version: number;
        storage_key: string;
        size_bytes: number;
        sha256: string;
        change_summary: string | null;
        created_at: number;
      }>();

    return (res.results ?? []).map((r) => ({
      id: r.id,
      artifactId: r.artifact_id,
      version: Number(r.version),
      storageKey: r.storage_key,
      sizeBytes: Number(r.size_bytes),
      sha256: r.sha256,
      changeSummary: r.change_summary ?? null,
      createdAt: Number(r.created_at),
    }));
  }

  async listArtifacts(
    query: ArtifactListQuery,
    now = Date.now()
  ): Promise<{ items: ArtifactRecord[]; total: number; limit: number; offset: number }> {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (query.ownerId) {
      conditions.push(`a.owner_id = ?`);
      params.push(query.ownerId);
    }

    if (query.format) {
      conditions.push(`a.format = ?`);
      params.push(query.format);
    }

    if (query.sourceChannel) {
      conditions.push(`a.source_channel = ?`);
      params.push(query.sourceChannel);
    }

    if (query.taskId) {
      conditions.push(`a.task_id = ?`);
      params.push(query.taskId);
    }

    if (typeof query.minSize === 'number') {
      conditions.push(`a.size_bytes >= ?`);
      params.push(query.minSize);
    }

    if (typeof query.maxSize === 'number') {
      conditions.push(`a.size_bytes <= ?`);
      params.push(query.maxSize);
    }

    if (typeof query.createdAfter === 'number') {
      conditions.push(`a.created_at >= ?`);
      params.push(query.createdAfter);
    }

    if (typeof query.createdBefore === 'number') {
      conditions.push(`a.created_at <= ?`);
      params.push(query.createdBefore);
    }

    if (query.status) {
      if (query.status === 'active') {
        conditions.push(`a.status = 'active' AND a.expires_at > ?`);
        params.push(now);
      } else if (query.status === 'expired') {
        conditions.push(`(a.status = 'expired' OR (a.status = 'active' AND a.expires_at <= ?))`);
        params.push(now);
      } else if (query.status === 'deleted') {
        conditions.push(`a.status = 'deleted'`);
      } else if (query.status === 'processing') {
        conditions.push(`a.status = 'processing'`);
      } else if (query.status === 'sharing') {
        conditions.push(
          `a.status = 'active' AND a.expires_at > ? AND EXISTS (
             SELECT 1 FROM file_shares fs
             WHERE fs.file_id = a.id
               AND fs.revoked_at IS NULL
               AND fs.expires_at > ?
               AND (fs.max_downloads IS NULL OR fs.download_count < fs.max_downloads)
           )`
        );
        params.push(now, now);
      }
    }

    if (query.search && query.search.trim().length > 0) {
      const pattern = `%${query.search.trim()}%`;
      conditions.push(`(a.filename LIKE ? OR a.id LIKE ? OR a.sha256 LIKE ? OR COALESCE(a.task_id, '') LIKE ?)`);
      params.push(pattern, pattern, pattern, pattern);
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRow = await this.db
      .prepare(`SELECT COUNT(*) AS total FROM artifacts a ${whereSql}`)
      .bind(...params)
      .first<{ total: number }>();

    const total = Number(countRow?.total ?? 0);

    const sortColumn =
      query.sortBy === 'size_bytes'
        ? 'a.size_bytes'
        : query.sortBy === 'expires_at'
          ? 'a.expires_at'
          : 'a.created_at';
    const sortDir = query.sortOrder === 'asc' ? 'ASC' : 'DESC';
    const limit = Math.min(100, Math.max(1, query.limit ?? 25));
    const offset = Math.max(0, query.offset ?? 0);

    const rowsRes = await this.db
      .prepare(
        `SELECT
           a.*,
           (SELECT COUNT(*) FROM file_shares fs
            WHERE fs.file_id = a.id AND fs.revoked_at IS NULL AND fs.expires_at > ?
              AND (fs.max_downloads IS NULL OR fs.download_count < fs.max_downloads)
           ) AS active_share_count,
           (SELECT COALESCE(SUM(fs2.download_count), 0) FROM file_shares fs2
            WHERE fs2.file_id = a.id
           ) AS total_downloads
         FROM artifacts a
         ${whereSql}
         ORDER BY ${sortColumn} ${sortDir}, a.id DESC
         LIMIT ? OFFSET ?`
      )
      .bind(now, ...params, limit, offset)
      .all<RawArtifactRow>();

    return {
      items: (rowsRes.results ?? []).map((r) => mapArtifactRow(r, now)),
      total,
      limit,
      offset,
    };
  }

  async getOverviewStats(ownerId?: string, now = Date.now()): Promise<OverviewStats> {
    const ownerWhere = ownerId ? 'WHERE owner_id = ?2' : '';
    const binds = ownerId ? [now, ownerId] : [now];

    const statsRow = await this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_files,
           SUM(CASE WHEN status = 'active' AND expires_at > ?1 THEN 1 ELSE 0 END) AS active_files,
           SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) AS processing_files,
           SUM(CASE WHEN status = 'expired' OR (status = 'active' AND expires_at <= ?1) THEN 1 ELSE 0 END) AS expired_files,
           SUM(CASE WHEN status = 'deleted' THEN 1 ELSE 0 END) AS deleted_files,
           COALESCE(SUM(CASE WHEN status != 'deleted' THEN size_bytes ELSE 0 END), 0) AS total_bytes
         FROM artifacts
         ${ownerWhere}`
      )
      .bind(...binds)
      .first<{
        total_files: number;
        active_files: number;
        processing_files: number;
        expired_files: number;
        deleted_files: number;
        total_bytes: number;
      }>();

    const shareWhere = ownerId
      ? 'WHERE fs.owner_id = ?2'
      : '';

    const shareRow = await this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN fs.revoked_at IS NULL AND fs.expires_at > ?1
                     AND (fs.max_downloads IS NULL OR fs.download_count < fs.max_downloads)
                     AND a.status = 'active' AND a.expires_at > ?1
               THEN 1 ELSE 0 END) AS active_shares,
           COALESCE(SUM(fs.download_count), 0) AS total_downloads
         FROM file_shares fs
         INNER JOIN artifacts a ON a.id = fs.file_id
         ${shareWhere}`
      )
      .bind(...binds)
      .first<{ active_shares: number; total_downloads: number }>();

    return {
      totalFiles: Number(statsRow?.total_files ?? 0),
      activeFiles: Number(statsRow?.active_files ?? 0),
      processingFiles: Number(statsRow?.processing_files ?? 0),
      expiredFiles: Number(statsRow?.expired_files ?? 0),
      deletedFiles: Number(statsRow?.deleted_files ?? 0),
      activeShares: Number(shareRow?.active_shares ?? 0),
      totalDownloads: Number(shareRow?.total_downloads ?? 0),
      totalBytes: Number(statsRow?.total_bytes ?? 0),
    };
  }

  async updateArtifactExpiresAt(artifactId: string, newExpiresAt: number, now = Date.now()): Promise<ArtifactRecord | null> {
    await this.db
      .prepare(
        `UPDATE artifacts
         SET expires_at = ?1,
             status = CASE WHEN status = 'expired' AND ?1 > ?2 THEN 'active' ELSE status END,
             updated_at = ?2
         WHERE id = ?3 AND status != 'deleted'`
      )
      .bind(newExpiresAt, now, artifactId)
      .run();

    return this.getArtifactById(artifactId, now);
  }

  /**
   * Soft-deletes the artifact record (preserving D1 audit lineage), cascades immediate revocation
   * to all active shares, and queues all physical R2 objects owned by this artifact for deletion.
   */
  async markArtifactDeleted(
    artifactId: string,
    now = Date.now(),
    reason = 'file_deleted'
  ): Promise<string[]> {
    const versions = await this.listArtifactVersions(artifactId);
    const current = await this.getArtifactById(artifactId, now);
    const keys = Array.from(
      new Set([
        ...(current ? [current.storageKey] : []),
        ...versions.map((v) => v.storageKey),
      ])
    );

    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `UPDATE artifacts
           SET status = 'deleted', deleted_at = ?1, updated_at = ?1
           WHERE id = ?2 AND status != 'deleted'`
        )
        .bind(now, artifactId),

      this.db
        .prepare(
          `UPDATE file_shares
           SET revoked_at = ?1, revoke_reason = ?2, updated_at = ?1
           WHERE file_id = ?3 AND revoked_at IS NULL`
        )
        .bind(now, reason, artifactId),
    ];

    for (const key of keys) {
      statements.push(
        this.db
          .prepare(
            `UPDATE storage_objects
             SET cleanup_status = 'pending_delete', next_retry_at = ?1
             WHERE object_key = ?2 AND cleanup_status = 'active'`
          )
          .bind(now, key)
      );
    }

    await this.db.batch(statements);
    return keys;
  }

  async getStorageObject(objectKey: string): Promise<StorageObjectRecord | null> {
    const row = await this.db
      .prepare(`SELECT * FROM storage_objects WHERE object_key = ?1`)
      .bind(objectKey)
      .first<{
        object_key: string;
        bucket: string;
        category: StorageCategory;
        size_bytes: number;
        sha256: string;
        mime_type: string;
        r2_etag: string | null;
        ref_count: number;
        cleanup_status: CleanupStatus;
        cleanup_attempts: number;
        next_retry_at: number;
        last_cleanup_error: string | null;
        created_at: number;
        deleted_at: number | null;
      }>();

    if (!row) return null;
    return {
      objectKey: row.object_key,
      bucket: row.bucket,
      category: row.category,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      mimeType: row.mime_type,
      r2Etag: row.r2_etag ?? null,
      refCount: Number(row.ref_count),
      cleanupStatus: row.cleanup_status,
      cleanupAttempts: Number(row.cleanup_attempts),
      nextRetryAt: Number(row.next_retry_at),
      lastCleanupError: row.last_cleanup_error ?? null,
      createdAt: Number(row.created_at),
      deletedAt: row.deleted_at !== null && row.deleted_at !== undefined ? Number(row.deleted_at) : null,
    };
  }

  async listSharesForFile(fileId: string): Promise<FileShareRecord[]> {
    const res = await this.db
      .prepare(`SELECT * FROM file_shares WHERE file_id = ?1 ORDER BY created_at DESC`)
      .bind(fileId)
      .all<{
        id: string;
        file_id: string;
        owner_id: string;
        token_hash: string;
        token_prefix: string;
        expires_at: number;
        max_downloads: number | null;
        download_count: number;
        revoked_at: number | null;
        revoke_reason: string | null;
        last_accessed_at: number | null;
        created_at: number;
        updated_at: number;
      }>();

    return (res.results ?? []).map((r) => ({
      id: r.id,
      fileId: r.file_id,
      ownerId: r.owner_id,
      tokenHash: r.token_hash,
      tokenPrefix: r.token_prefix,
      expiresAt: Number(r.expires_at),
      maxDownloads: r.max_downloads !== null && r.max_downloads !== undefined ? Number(r.max_downloads) : null,
      downloadCount: Number(r.download_count),
      revokedAt: r.revoked_at !== null && r.revoked_at !== undefined ? Number(r.revoked_at) : null,
      revokeReason: r.revoke_reason ?? null,
      lastAccessedAt:
        r.last_accessed_at !== null && r.last_accessed_at !== undefined ? Number(r.last_accessed_at) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  async listDownloadEventsForFile(fileId: string, limit = 50): Promise<DownloadEventRecord[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM download_events
         WHERE file_id = ?1
         ORDER BY created_at DESC
         LIMIT ?2`
      )
      .bind(fileId, limit)
      .all<{
        id: string;
        share_id: string | null;
        file_id: string | null;
        event_type: string;
        ip_hash: string;
        user_agent: string | null;
        client_hint: string;
        http_status: number;
        detail: string | null;
        created_at: number;
      }>();

    return (res.results ?? []).map((r) => ({
      id: r.id,
      shareId: r.share_id ?? null,
      fileId: r.file_id ?? null,
      eventType: r.event_type as DownloadEventRecord['eventType'],
      ipHash: r.ip_hash,
      userAgent: r.user_agent ?? null,
      clientHint: r.client_hint as DownloadEventRecord['clientHint'],
      httpStatus: Number(r.http_status),
      detail: r.detail ?? null,
      createdAt: Number(r.created_at),
    }));
  }

  async recordJob(job: Omit<ArtifactJobRecord, 'id'> & { id?: string }): Promise<void> {
    const id = job.id ?? generateEntityId('job');
    await this.db
      .prepare(
        `INSERT INTO artifact_jobs (
          id, owner_id, artifact_id, operation, status, error_message, metrics_json, started_at, completed_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
      )
      .bind(
        id,
        job.ownerId,
        job.artifactId,
        job.operation,
        job.status,
        job.errorMessage,
        job.metricsJson,
        job.startedAt,
        job.completedAt
      )
      .run();
  }
}
