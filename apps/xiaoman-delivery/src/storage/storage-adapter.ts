import { AwsClient } from 'aws4fetch';
import { DeliveryAppError, type StorageCategory } from '../types';
import {
  buildRfc5987ContentDisposition,
  encodeS3Key,
  sha256Hex,
  toUint8Array,
} from '../utils/crypto';

export const MIN_PRESIGN_TTL_SECONDS = 60;
export const MAX_PRESIGN_TTL_SECONDS = 300;
export const DEFAULT_PRESIGN_TTL_SECONDS = 300;

export interface PutStorageObjectInput {
  readonly category: StorageCategory;
  readonly body: Uint8Array | ArrayBuffer;
  readonly mimeType: string;
  readonly expectedSha256?: string;
  readonly customMetadata?: Readonly<Record<string, string>>;
  readonly now?: Date;
}

export interface StoredObjectReceipt {
  readonly objectKey: string;
  readonly bucket: string;
  readonly category: StorageCategory;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly mimeType: string;
  readonly etag: string | null;
}

export interface HeadStorageObjectResult {
  readonly sizeBytes: number;
  readonly etag: string | null;
  readonly mimeType: string | null;
}

export interface PresignDownloadInput {
  readonly objectKey: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly ttlSeconds?: number;
  readonly disposition?: 'attachment' | 'inline';
  readonly now?: Date;
}

export interface PresignedDownloadGrant {
  readonly url: string;
  readonly expiresAt: number;
  readonly ttlSeconds: number;
}

export interface StorageAdapter {
  putObject(input: PutStorageObjectInput): Promise<StoredObjectReceipt>;
  headObject(objectKey: string): Promise<HeadStorageObjectResult | null>;
  deleteObject(objectKey: string): Promise<void>;
  createPresignedDownloadUrl(input: PresignDownloadInput): Promise<PresignedDownloadGrant>;
}

export interface R2StorageAdapterConfig {
  readonly bucketBinding: R2Bucket;
  readonly bucketName: string;
  readonly accountId: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly s3EndpointOverride?: string;
  readonly defaultPresignTtlSeconds?: number;
}

const VALID_CATEGORIES = new Set<StorageCategory>([
  'generated',
  'user-uploads',
  'previews',
  'exports',
]);

// Isolate-level AwsClient cache so AwsClient's internal derived signing key Map (`this.cache`)
// is reused across requests within the same Worker isolate.
const awsClientCache = new Map<string, AwsClient>();

function getOrCreateAwsClient(accessKeyId: string, secretAccessKey: string): AwsClient {
  const cacheKey = `${accessKeyId}:${secretAccessKey.slice(0, 8)}:${secretAccessKey.length}`;
  let client = awsClientCache.get(cacheKey);
  if (!client) {
    client = new AwsClient({
      accessKeyId,
      secretAccessKey,
      service: 's3',
      region: 'auto',
    });
    if (awsClientCache.size >= 16) {
      const oldest = awsClientCache.keys().next().value;
      if (oldest) awsClientCache.delete(oldest);
    }
    awsClientCache.set(cacheKey, client);
  }
  return client;
}

/**
 * Generates a decoupled, non-guessable, category-isolated physical R2 key:
 * `artifacts/{category}/{YYYY}/{MM}/{uuid}`
 */
export function buildStorageObjectKey(category: StorageCategory, now = new Date()): string {
  if (!VALID_CATEGORIES.has(category)) {
    throw new DeliveryAppError(400, 'BAD_REQUEST', `Unsupported storage category: ${String(category)}`);
  }
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const objectId = crypto.randomUUID();
  return `artifacts/${category}/${yyyy}/${mm}/${objectId}`;
}

export function clampPresignTtlSeconds(ttlSeconds?: number): number {
  const raw =
    typeof ttlSeconds === 'number' && Number.isFinite(ttlSeconds)
      ? Math.floor(ttlSeconds)
      : DEFAULT_PRESIGN_TTL_SECONDS;
  return Math.min(MAX_PRESIGN_TTL_SECONDS, Math.max(MIN_PRESIGN_TTL_SECONDS, raw));
}

function formatAmzDate(date: Date): string {
  // YYYYMMDD'T'HHMMSS'Z'
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

export class R2StorageAdapter implements StorageAdapter {
  private readonly bucketBinding: R2Bucket;
  private readonly bucketName: string;
  private readonly accountId: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly s3EndpointOverride?: string;
  private readonly defaultPresignTtlSeconds: number;

  constructor(config: R2StorageAdapterConfig) {
    this.bucketBinding = config.bucketBinding;
    this.bucketName = config.bucketName;
    this.accountId = config.accountId;
    this.accessKeyId = config.accessKeyId;
    this.secretAccessKey = config.secretAccessKey;
    this.s3EndpointOverride = config.s3EndpointOverride;
    this.defaultPresignTtlSeconds = clampPresignTtlSeconds(config.defaultPresignTtlSeconds);
  }

  async putObject(input: PutStorageObjectInput): Promise<StoredObjectReceipt> {
    const bytes = toUint8Array(input.body);
    const computedSha256 = await sha256Hex(bytes);

    if (input.expectedSha256) {
      const normalizedExpected = input.expectedSha256.trim().toLowerCase();
      if (normalizedExpected !== computedSha256) {
        throw new DeliveryAppError(
          422,
          'INTEGRITY_MISMATCH',
          `File SHA-256 mismatch: expected ${normalizedExpected}, computed ${computedSha256}`
        );
      }
    }

    const now = input.now ?? new Date();
    const objectKey = buildStorageObjectKey(input.category, now);

    let r2Obj: R2Object | null;
    try {
      r2Obj = await this.bucketBinding.put(objectKey, bytes, {
        httpMetadata: {
          contentType: input.mimeType,
        },
        customMetadata: {
          sha256: computedSha256,
          category: input.category,
          ...(input.customMetadata ?? {}),
        },
      });
    } catch (err) {
      throw new DeliveryAppError(502, 'STORAGE_ERROR', 'Failed to write object to private R2 bucket', {
        expose: false,
        cause: err,
      });
    }

    return {
      objectKey,
      bucket: this.bucketName,
      category: input.category,
      sizeBytes: bytes.byteLength,
      sha256: computedSha256,
      mimeType: input.mimeType,
      etag: r2Obj?.etag ?? null,
    };
  }

  async headObject(objectKey: string): Promise<HeadStorageObjectResult | null> {
    const head = await this.bucketBinding.head(objectKey);
    if (!head) return null;
    return {
      sizeBytes: head.size,
      etag: head.etag ?? null,
      mimeType: head.httpMetadata?.contentType ?? null,
    };
  }

  async deleteObject(objectKey: string): Promise<void> {
    await this.bucketBinding.delete(objectKey);
  }

  async createPresignedDownloadUrl(input: PresignDownloadInput): Promise<PresignedDownloadGrant> {
    if (!this.accessKeyId || !this.secretAccessKey || (!this.accountId && !this.s3EndpointOverride)) {
      throw new DeliveryAppError(
        500,
        'STORAGE_ERROR',
        'R2 S3 signing credentials are not configured on the Delivery Worker',
        { expose: false }
      );
    }

    const ttlSeconds = clampPresignTtlSeconds(input.ttlSeconds ?? this.defaultPresignTtlSeconds);
    const now = input.now ?? new Date();

    const baseEndpoint = this.s3EndpointOverride
      ? this.s3EndpointOverride.replace(/\/+$/g, '')
      : `https://${this.accountId}.r2.cloudflarestorage.com`;

    const targetUrl = new URL(`${baseEndpoint}/${encodeURIComponent(this.bucketName)}/${encodeS3Key(input.objectKey)}`);

    // CRITICAL (verified from aws4fetch/src/main.js:203-205):
    // aws4fetch defaults X-Amz-Expires to 86400s (24h) if not pre-populated on url.searchParams!
    targetUrl.searchParams.set('X-Amz-Expires', String(ttlSeconds));
    targetUrl.searchParams.set(
      'response-content-disposition',
      buildRfc5987ContentDisposition(input.filename, input.disposition ?? 'attachment')
    );
    if (input.mimeType) {
      targetUrl.searchParams.set('response-content-type', input.mimeType);
    }

    const aws = getOrCreateAwsClient(this.accessKeyId, this.secretAccessKey);
    const signedReq = await aws.sign(targetUrl.toString(), {
      method: 'GET',
      aws: {
        signQuery: true,
        datetime: formatAmzDate(now),
        service: 's3',
        region: 'auto',
      },
    });

    return {
      url: signedReq.url,
      ttlSeconds,
      expiresAt: now.getTime() + ttlSeconds * 1000,
    };
  }
}
