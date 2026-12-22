import type { DownloadEventType } from '../types';
import { classifyClientHint, generateEntityId, hashClientIp } from '../utils/crypto';

export interface RecordDownloadEventInput {
  readonly shareId?: string | null;
  readonly fileId?: string | null;
  readonly eventType: DownloadEventType;
  readonly request: Request;
  readonly httpStatus: number;
  readonly detail?: string | null;
  readonly now?: number;
}

export function extractClientIp(request: Request): string {
  return (
    request.headers.get('CF-Connecting-IP') ??
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ??
    '127.0.0.1'
  );
}

export class AuditService {
  constructor(
    private readonly db: D1Database,
    private readonly ipSalt = 'xiaoman-delivery-v1'
  ) {}

  async recordEvent(input: RecordDownloadEventInput): Promise<void> {
    const now = input.now ?? Date.now();
    const rawIp = extractClientIp(input.request);
    const ipHash = await hashClientIp(rawIp, this.ipSalt);
    const rawUa = input.request.headers.get('User-Agent');
    const safeUa = rawUa ? rawUa.slice(0, 256) : null;
    const clientHint = classifyClientHint(safeUa);
    const id = generateEntityId('evt');

    try {
      await this.db
        .prepare(
          `INSERT INTO download_events (
            id, share_id, file_id, event_type, ip_hash, user_agent, client_hint, http_status, detail, created_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`
        )
        .bind(
          id,
          input.shareId ?? null,
          input.fileId ?? null,
          input.eventType,
          ipHash,
          safeUa,
          clientHint,
          input.httpStatus,
          input.detail ?? null,
          now
        )
        .run();
    } catch (err) {
      // Never leak tokens even if DB audit logging encounters an unexpected error
      console.error('[AuditService] Failed to persist download_event:', err instanceof Error ? err.message : 'unknown');
    }
  }
}
