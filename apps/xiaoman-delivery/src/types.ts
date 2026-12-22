export type StorageCategory = 'generated' | 'user-uploads' | 'previews' | 'exports';

export type ArtifactFormat = 'docx' | 'pdf' | 'pptx' | 'xlsx' | 'other';

export type ArtifactStatus = 'processing' | 'active' | 'expired' | 'deleted';

export type CleanupStatus = 'active' | 'pending_delete' | 'retry_wait' | 'deleted';

export type SourceChannel = 'qq_c2c' | 'qq_group' | 'dashboard' | 'api';

export type DownloadEventType =
  | 'page_view'
  | 'head_probe'
  | 'grant_issued'
  | 'denied_not_found'
  | 'denied_expired'
  | 'denied_revoked'
  | 'denied_limit'
  | 'denied_file_unavailable'
  | 'denied_rate_limit';

export type ClientHint = 'qq_scanner' | 'qq_mobile' | 'qq_windows' | 'browser' | 'cli_or_bot';

export interface DeliveryEnv {
  readonly ARTIFACTS_BUCKET: R2Bucket;
  readonly DELIVERY_DB: D1Database;

  // Non-sensitive configuration vars
  readonly PUBLIC_DOWNLOAD_BASE_URL?: string;
  readonly PRESIGN_TTL_SECONDS?: string;
  readonly DEFAULT_FILE_TTL_SECONDS?: string;
  readonly TEMP_FILE_TTL_SECONDS?: string;
  readonly DEFAULT_SHARE_TTL_SECONDS?: string;
  readonly CLEANUP_GRACE_SECONDS?: string;
  readonly RATE_LIMIT_MAX_PER_MINUTE?: string;

  // Secrets
  readonly R2_ACCOUNT_ID?: string;
  readonly R2_BUCKET_NAME?: string;
  readonly R2_ACCESS_KEY_ID?: string;
  readonly R2_SECRET_ACCESS_KEY?: string;
  readonly R2_S3_ENDPOINT_OVERRIDE?: string;
  readonly DELIVERY_API_KEYS?: string;
  readonly DASHBOARD_ADMIN_TOKEN?: string;
  readonly AUDIT_IP_SALT?: string;
}

export interface AuthPrincipal {
  readonly role: 'admin' | 'service';
  readonly ownerId: string | null;
}

export interface DeliveryVariables {
  requestId: string;
  principal: AuthPrincipal;
}

export interface StorageObjectRecord {
  readonly objectKey: string;
  readonly bucket: string;
  readonly category: StorageCategory;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly mimeType: string;
  readonly r2Etag: string | null;
  readonly refCount: number;
  readonly cleanupStatus: CleanupStatus;
  readonly cleanupAttempts: number;
  readonly nextRetryAt: number;
  readonly lastCleanupError: string | null;
  readonly createdAt: number;
  readonly deletedAt: number | null;
}

export interface ArtifactRecord {
  readonly id: string;
  readonly ownerId: string;
  readonly conversationId: string | null;
  readonly taskId: string | null;
  readonly sourceChannel: string;
  readonly filename: string;
  readonly format: ArtifactFormat;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly storageKey: string;
  readonly currentVersion: number;
  readonly status: ArtifactStatus;
  readonly effectiveStatus: ArtifactStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
  readonly deletedAt: number | null;
  readonly activeShareCount?: number;
  readonly totalDownloads?: number;
}

export interface ArtifactVersionRecord {
  readonly id: string;
  readonly artifactId: string;
  readonly version: number;
  readonly storageKey: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly changeSummary: string | null;
  readonly createdAt: number;
}

export interface FileShareRecord {
  readonly id: string;
  readonly fileId: string;
  readonly ownerId: string;
  readonly tokenHash: string;
  readonly tokenPrefix: string;
  readonly expiresAt: number;
  readonly maxDownloads: number | null;
  readonly downloadCount: number;
  readonly revokedAt: number | null;
  readonly revokeReason: string | null;
  readonly lastAccessedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface PublicShareView {
  readonly id: string;
  readonly fileId: string;
  readonly tokenPrefix: string;
  readonly expiresAt: number;
  readonly maxDownloads: number | null;
  readonly downloadCount: number;
  readonly remainingDownloads: number | null;
  readonly revokedAt: number | null;
  readonly revokeReason: string | null;
  readonly lastAccessedAt: number | null;
  readonly createdAt: number;
  readonly isActive: boolean;
}

export interface IssuedShareResult extends PublicShareView {
  readonly token: string;
  readonly sharePageUrl: string;
  readonly directDownloadUrl: string;
}

export interface DownloadEventRecord {
  readonly id: string;
  readonly shareId: string | null;
  readonly fileId: string | null;
  readonly eventType: DownloadEventType;
  readonly ipHash: string;
  readonly userAgent: string | null;
  readonly clientHint: ClientHint;
  readonly httpStatus: number;
  readonly detail: string | null;
  readonly createdAt: number;
}

export interface ArtifactJobRecord {
  readonly id: string;
  readonly ownerId: string;
  readonly artifactId: string | null;
  readonly operation: string;
  readonly status: 'running' | 'succeeded' | 'failed';
  readonly errorMessage: string | null;
  readonly metricsJson: string | null;
  readonly startedAt: number;
  readonly completedAt: number | null;
}

export interface OverviewStats {
  readonly totalFiles: number;
  readonly activeFiles: number;
  readonly processingFiles: number;
  readonly expiredFiles: number;
  readonly deletedFiles: number;
  readonly activeShares: number;
  readonly totalDownloads: number;
  readonly totalBytes: number;
}

export interface ArtifactListQuery {
  readonly ownerId?: string;
  readonly status?: ArtifactStatus | 'sharing';
  readonly format?: ArtifactFormat;
  readonly sourceChannel?: string;
  readonly taskId?: string;
  readonly search?: string;
  readonly minSize?: number;
  readonly maxSize?: number;
  readonly createdAfter?: number;
  readonly createdBefore?: number;
  readonly sortBy?: 'created_at' | 'size_bytes' | 'expires_at';
  readonly sortOrder?: 'asc' | 'desc';
  readonly limit?: number;
  readonly offset?: number;
}

export type DeliveryErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_OWNER'
  | 'FILE_NOT_FOUND'
  | 'FILE_EXPIRED'
  | 'FILE_DELETED'
  | 'FILE_UNAVAILABLE'
  | 'SHARE_NOT_FOUND'
  | 'SHARE_EXPIRED'
  | 'SHARE_REVOKED'
  | 'DOWNLOAD_LIMIT_REACHED'
  | 'INTEGRITY_MISMATCH'
  | 'RATE_LIMITED'
  | 'STORAGE_ERROR'
  | 'INTERNAL_ERROR';

export class DeliveryAppError extends Error {
  public readonly status: number;
  public readonly code: DeliveryErrorCode;
  public readonly expose: boolean;

  constructor(
    status: number,
    code: DeliveryErrorCode,
    message: string,
    options?: { expose?: boolean; cause?: unknown }
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'DeliveryAppError';
    this.status = status;
    this.code = code;
    this.expose = options?.expose ?? status < 500;
  }
}
