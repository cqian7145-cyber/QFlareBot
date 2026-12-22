import type { StorageAdapter } from '../storage/storage-adapter';
import { generateEntityId } from '../utils/crypto';

export const DEFAULT_CLEANUP_GRACE_MS = 5 * 60 * 1000; // 5 minutes (aligned with 300s presign TTL)
export const BASE_RETRY_BACKOFF_MS = 5 * 60 * 1000;   // 5 minutes initial backoff
export const MAX_RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6 hours max backoff

export interface CleanupRunOptions {
  readonly now?: number;
  readonly graceMs?: number;
  readonly batchLimit?: number;
}

export interface CleanupRunReport {
  readonly startedAt: number;
  readonly completedAt: number;
  readonly newlyExpiredArtifacts: number;
  readonly newlyQueuedObjects: number;
  readonly processedObjects: number;
  readonly deletedObjects: number;
  readonly failedObjects: number;
}

export function computeCleanupBackoffMs(attemptsSoFar: number): number {
  const factor = Math.pow(2, Math.max(0, Math.min(8, attemptsSoFar)));
  return Math.min(MAX_RETRY_BACKOFF_MS, BASE_RETRY_BACKOFF_MS * factor);
}

export class ExpirationService {
  constructor(
    private readonly db: D1Database,
    private readonly storageAdapter: StorageAdapter,
    private readonly defaultGraceMs = DEFAULT_CLEANUP_GRACE_MS
  ) {}

  async runCleanup(options?: CleanupRunOptions): Promise<CleanupRunReport> {
    const startedAt = options?.now ?? Date.now();
    const graceMs = options?.graceMs ?? this.defaultGraceMs;
    const batchLimit = Math.min(100, Math.max(1, options?.batchLimit ?? 50));
    const physicalDeleteCutoff = startedAt - graceMs;

    // Step 1: Transition active files whose 7-day (or 24h temp) retention has elapsed to 'expired'.
    // Note: Share expiration NEVER expires or deletes artifacts; only artifacts.expires_at governs file expiry.
    const expireRes = await this.db
      .prepare(
        `UPDATE artifacts
         SET status = 'expired', updated_at = ?1
         WHERE status = 'active' AND expires_at <= ?1`
      )
      .bind(startedAt)
      .run();
    const newlyExpiredArtifacts = Number(expireRes.meta?.changes ?? 0);

    // Step 2: Queue active storage_objects for physical R2 deletion once all referencing artifacts
    // are either explicitly 'deleted' or 'expired' past the 5-minute grace window.
    const queueRes = await this.db
      .prepare(
        `UPDATE storage_objects
         SET cleanup_status = 'pending_delete',
             next_retry_at = ?1
         WHERE cleanup_status = 'active'
           AND NOT EXISTS (
             SELECT 1 FROM artifacts a
             WHERE a.storage_key = storage_objects.object_key
               AND a.status IN ('processing', 'active')
           )
           AND NOT EXISTS (
             SELECT 1 FROM artifacts a2
             WHERE a2.storage_key = storage_objects.object_key
               AND a2.status = 'expired'
               AND a2.expires_at > ?2
           )
           AND NOT EXISTS (
             SELECT 1 FROM artifact_versions av
             INNER JOIN artifacts a3 ON a3.id = av.artifact_id
             WHERE av.storage_key = storage_objects.object_key
               AND (
                 a3.status IN ('processing', 'active')
                 OR (a3.status = 'expired' AND a3.expires_at > ?2)
               )
           )`
      )
      .bind(startedAt, physicalDeleteCutoff)
      .run();
    const newlyQueuedObjects = Number(queueRes.meta?.changes ?? 0);

    // Step 3: Pull bounded batch of due storage_objects (skipping retry_wait items whose next_retry_at > startedAt)
    const dueRows = await this.db
      .prepare(
        `SELECT object_key, cleanup_attempts
         FROM storage_objects
         WHERE cleanup_status IN ('pending_delete', 'retry_wait')
           AND next_retry_at <= ?1
         ORDER BY next_retry_at ASC, created_at ASC
         LIMIT ?2`
      )
      .bind(startedAt, batchLimit)
      .all<{ object_key: string; cleanup_attempts: number }>();

    const candidates = dueRows.results ?? [];
    let deletedObjects = 0;
    let failedObjects = 0;

    for (const candidate of candidates) {
      try {
        // Delete physical R2 object FIRST before marking storage_objects deleted
        await this.storageAdapter.deleteObject(candidate.object_key);

        await this.db
          .prepare(
            `UPDATE storage_objects
             SET cleanup_status = 'deleted',
                 deleted_at = ?1,
                 last_cleanup_error = NULL
             WHERE object_key = ?2
               AND cleanup_status IN ('pending_delete', 'retry_wait')`
          )
          .bind(startedAt, candidate.object_key)
          .run();

        deletedObjects++;
      } catch (err) {
        failedObjects++;
        const attempts = Number(candidate.cleanup_attempts ?? 0);
        const backoffMs = computeCleanupBackoffMs(attempts);
        const nextRetryAt = startedAt + backoffMs;
        const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 300);

        await this.db
          .prepare(
            `UPDATE storage_objects
             SET cleanup_status = 'retry_wait',
                 cleanup_attempts = cleanup_attempts + 1,
                 next_retry_at = ?1,
                 last_cleanup_error = ?2
             WHERE object_key = ?3
               AND cleanup_status IN ('pending_delete', 'retry_wait')`
          )
          .bind(nextRetryAt, errMsg, candidate.object_key)
          .run();
      }
    }

    const completedAt = Date.now();
    const report: CleanupRunReport = {
      startedAt,
      completedAt: Math.max(startedAt, completedAt),
      newlyExpiredArtifacts,
      newlyQueuedObjects,
      processedObjects: candidates.length,
      deletedObjects,
      failedObjects,
    };

    if (newlyExpiredArtifacts > 0 || candidates.length > 0) {
      await this.db
        .prepare(
          `INSERT INTO artifact_jobs (
            id, owner_id, artifact_id, operation, status, error_message, metrics_json, started_at, completed_at
          ) VALUES (?1, 'system:cron', NULL, 'lifecycle_cleanup', ?2, ?3, ?4, ?5, ?6)`
        )
        .bind(
          generateEntityId('job'),
          failedObjects > 0 ? 'failed' : 'succeeded',
          failedObjects > 0 ? `${failedObjects} storage object(s) scheduled for backoff retry` : null,
          JSON.stringify(report),
          report.startedAt,
          report.completedAt
        )
        .run();
    }

    return report;
  }
}
