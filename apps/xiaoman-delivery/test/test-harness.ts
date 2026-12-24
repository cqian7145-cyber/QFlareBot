import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { AwsClient } from 'aws4fetch';
import { createDeliveryApp } from '../src/index';
import type { DeliveryEnv } from '../src/types';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const MIGRATION_0001_PATH = resolve(__dirname, '../migrations/0001_delivery_engine_v1.sql');
export const ROLLBACK_0001_PATH = resolve(__dirname, '../scripts/rollback/0001_rollback.sql');

class SqliteD1PreparedStatement {
  private boundValues: unknown[] = [];

  constructor(
    private readonly sqlite: DatabaseSync,
    private readonly sql: string
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    const clone = new SqliteD1PreparedStatement(this.sqlite, this.sql);
    clone.boundValues = values.map((v) => (v === undefined ? null : v));
    return clone as unknown as D1PreparedStatement;
  }

  private normalizeParams(): Record<number, unknown> | unknown[] {
    // SQLite in node:sqlite supports both `?` positional and `?1, ?2` numbered parameters
    // when passed positional args, EXCEPT when `?1` is referenced multiple times in the SQL!
    // Look at our SQL queries: e.g. `expires_at > ?1 ... updated_at = ?1`.
    // In SQLite C API, passing positional parameters `stmt.run(...params)` binds parameter index 1 to arg[0], index 2 to arg[1], etc.,
    // AND every occurrence of `?1` in the SQL automatically shares parameter slot 1!
    return this.boundValues;
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.sqlite.prepare(this.sql);
    const params = this.normalizeParams() as Array<string | number | bigint | Uint8Array | null>;
    const row = stmt.get(...params) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName) {
      return (row[colName] as T) ?? null;
    }
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.sqlite.prepare(this.sql);
    const params = this.normalizeParams() as Array<string | number | bigint | Uint8Array | null>;
    const rows = stmt.all(...params) as T[];
    return {
      results: rows,
      success: true,
      meta: {
        duration: 0,
        changes: 0,
        last_row_id: 0,
        changed_db: false,
        size_after: 0,
        rows_read: rows.length,
        rows_written: 0,
      },
    } as unknown as D1Result<T>;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.sqlite.prepare(this.sql);
    const params = this.normalizeParams() as Array<string | number | bigint | Uint8Array | null>;
    const res = stmt.run(...params);
    const changes = Number(res.changes ?? 0);
    return {
      results: [],
      success: true,
      meta: {
        duration: 0,
        changes,
        last_row_id: Number(res.lastInsertRowid ?? 0),
        changed_db: changes > 0,
        size_after: 0,
        rows_read: 0,
        rows_written: changes,
      },
    } as unknown as D1Result<T>;
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const allRes = await this.all<Record<string, unknown>>();
    return (allRes.results ?? []).map((r) => Object.values(r) as unknown as T);
  }
}

export class SqliteD1Database {
  public readonly sqlite: DatabaseSync;

  constructor() {
    this.sqlite = new DatabaseSync(':memory:');
    this.sqlite.exec('PRAGMA foreign_keys = ON;');
  }

  prepare(query: string): D1PreparedStatement {
    return new SqliteD1PreparedStatement(this.sqlite, query) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const results: D1Result<T>[] = [];
      for (const stmt of statements) {
        results.push(await stmt.run<T>());
      }
      this.sqlite.exec('COMMIT');
      return results;
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.sqlite.exec(query);
    return { count: 1, duration: 0 };
  }

  async dump(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }
}

interface StoredMockR2Object {
  bytes: Uint8Array;
  contentType: string;
  customMetadata: Record<string, string>;
  etag: string;
  uploaded: Date;
}

/**
 * Private in-memory R2Bucket + S3 SigV4 HTTP Gateway simulator.
 * - Direct HTTP access WITHOUT valid AWS Signature V4 returns `403 AccessDenied`.
 * - Verifies exact `X-Amz-Signature`, `X-Amz-Date`, `X-Amz-Expires`, and HTTP Method (`GET`).
 * - Honors signed `response-content-disposition`, `response-content-type`, and `Range: bytes=start-end` (`206 Partial Content`).
 */
export class PrivateMockR2 {
  public readonly objects = new Map<string, StoredMockR2Object>();
  public failNextDeleteCount = 0;

  constructor(
    public readonly bucketName: string,
    private readonly accessKeyId: string,
    private readonly secretAccessKey: string,
    private readonly getNow: () => number
  ) {}

  asR2Bucket(): R2Bucket {
    const self = this;
    return {
      async put(
        key: string,
        value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
        options?: R2PutOptions
      ): Promise<R2Object> {
        let bytes: Uint8Array;
        if (value instanceof Uint8Array) {
          bytes = new Uint8Array(value);
        } else if (value instanceof ArrayBuffer) {
          bytes = new Uint8Array(value);
        } else if (ArrayBuffer.isView(value)) {
          bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        } else if (typeof value === 'string') {
          bytes = new TextEncoder().encode(value);
        } else if (value && typeof (value as Blob).arrayBuffer === 'function') {
          bytes = new Uint8Array(await (value as Blob).arrayBuffer());
        } else {
          bytes = new Uint8Array(0);
        }

        const httpMeta = (options?.httpMetadata as R2HTTPMetadata | undefined) ?? {};
        const etag = `"etag-${bytes.byteLength}-${self.getNow()}"`;
        const entry: StoredMockR2Object = {
          bytes,
          contentType: httpMeta.contentType ?? 'application/octet-stream',
          customMetadata: options?.customMetadata ?? {},
          etag,
          uploaded: new Date(self.getNow()),
        };
        self.objects.set(key, entry);
        return {
          key,
          size: bytes.byteLength,
          etag,
          httpEtag: etag,
          uploaded: entry.uploaded,
          version: '1',
          checksums: {},
          httpMetadata: { contentType: entry.contentType },
          customMetadata: entry.customMetadata,
          storageClass: 'Standard',
          writeHttpMetadata(headers: Headers) {
            headers.set('Content-Type', entry.contentType);
          },
        } as unknown as R2Object;
      },

      async head(key: string): Promise<R2Object | null> {
        const entry = self.objects.get(key);
        if (!entry) return null;
        return {
          key,
          size: entry.bytes.byteLength,
          etag: entry.etag,
          httpEtag: entry.etag,
          uploaded: entry.uploaded,
          httpMetadata: { contentType: entry.contentType },
          customMetadata: entry.customMetadata,
        } as unknown as R2Object;
      },

      async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
        const entry = self.objects.get(key);
        if (!entry) return null;
        return {
          key,
          size: entry.bytes.byteLength,
          etag: entry.etag,
          body: new ReadableStream({
            start(controller) {
              const range = options?.range as { offset?: number; length?: number } | undefined;
              controller.enqueue(range ? entry.bytes.slice(range.offset ?? 0, (range.offset ?? 0) + (range.length ?? entry.bytes.length)) : entry.bytes);
              controller.close();
            },
          }),
          arrayBuffer: async () => entry.bytes.buffer.slice(
            entry.bytes.byteOffset,
            entry.bytes.byteOffset + entry.bytes.byteLength
          ),
        } as unknown as R2ObjectBody;
      },

      async delete(keys: string | string[]): Promise<void> {
        if (self.failNextDeleteCount > 0) {
          self.failNextDeleteCount -= 1;
          throw new Error('Simulated transient R2 delete network failure');
        }
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) {
          self.objects.delete(k);
        }
      },
    } as unknown as R2Bucket;
  }

  /**
   * Simulates Cloudflare R2's private S3 HTTP endpoint (`https://<account>.r2.cloudflarestorage.com/<bucket>/<key>`).
   */
  async handleS3HttpRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sig = url.searchParams.get('X-Amz-Signature');
    const amzDate = url.searchParams.get('X-Amz-Date');
    const amzExpiresStr = url.searchParams.get('X-Amz-Expires');
    const credential = url.searchParams.get('X-Amz-Credential') ?? '';

    // 1. Private bucket enforcement: reject any unsigned public access
    if (!sig || !amzDate || !amzExpiresStr || !credential.startsWith(`${this.accessKeyId}/`)) {
      return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    }

    // 2. Parse X-Amz-Date (YYYYMMDDTHHMMSSZ) and check expiration against virtual clock
    const m = amzDate.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
    if (!m) {
      return new Response('<Error><Code>AuthorizationQueryParametersError</Code></Error>', { status: 403 });
    }
    const signedAtMs = Date.UTC(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6])
    );
    const expiresSec = Number.parseInt(amzExpiresStr, 10);
    if (!Number.isFinite(expiresSec) || expiresSec <= 0 || this.getNow() > signedAtMs + expiresSec * 1000) {
      return new Response('<Error><Code>ExpiredToken</Code></Error>', { status: 403 });
    }

    // 3. Cryptographically re-compute SigV4 signature for the incoming HTTP method + query params
    const unsignedUrl = new URL(url.toString());
    unsignedUrl.searchParams.delete('X-Amz-Signature');
    // Note: Keep X-Amz-Algorithm, X-Amz-Credential, X-Amz-Date, X-Amz-Expires, X-Amz-SignedHeaders, response-content-*
    // Actually aws4fetch re-sets X-Amz-* when signQuery=true, so strip X-Amz-Algorithm/Credential/Date/SignedHeaders
    // while keeping X-Amz-Expires & custom query params, and pass `datetime: amzDate`!
    unsignedUrl.searchParams.delete('X-Amz-Algorithm');
    unsignedUrl.searchParams.delete('X-Amz-Credential');
    unsignedUrl.searchParams.delete('X-Amz-Date');
    unsignedUrl.searchParams.delete('X-Amz-SignedHeaders');

    const verifier = new AwsClient({
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      service: 's3',
      region: 'auto',
    });
    const expectedSigned = await verifier.sign(unsignedUrl.toString(), {
      method: request.method,
      aws: {
        signQuery: true,
        datetime: amzDate,
        service: 's3',
        region: 'auto',
      },
    });
    const expectedSig = new URL(expectedSigned.url).searchParams.get('X-Amz-Signature');
    if (!expectedSig || expectedSig !== sig) {
      return new Response('<Error><Code>SignatureDoesNotMatch</Code></Error>', { status: 403 });
    }

    // 4. Resolve bucket & object key
    const segments = url.pathname.replace(/^\/+/, '').split('/');
    const reqBucket = decodeURIComponent(segments[0] ?? '');
    const objectKey = segments.slice(1).map((s) => decodeURIComponent(s)).join('/');
    if (reqBucket !== this.bucketName) {
      return new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 });
    }

    const stored = this.objects.get(objectKey);
    if (!stored) {
      return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    }

    const headers = new Headers();
    headers.set(
      'Content-Type',
      url.searchParams.get('response-content-type') ?? stored.contentType
    );
    const respDisposition = url.searchParams.get('response-content-disposition');
    if (respDisposition) {
      headers.set('Content-Disposition', respDisposition);
    }
    headers.set('Accept-Ranges', 'bytes');
    headers.set('ETag', stored.etag);

    const totalSize = stored.bytes.byteLength;
    const rangeHeader = request.headers.get('Range');
    if (rangeHeader) {
      const rm = rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
      if (!rm) {
        headers.set('Content-Range', `bytes */${totalSize}`);
        return new Response(null, { status: 416, headers });
      }
      const start = Number.parseInt(rm[1], 10);
      const end = rm[2] ? Number.parseInt(rm[2], 10) : totalSize - 1;
      if (start >= totalSize || end >= totalSize || start > end) {
        headers.set('Content-Range', `bytes */${totalSize}`);
        return new Response(null, { status: 416, headers });
      }
      const slice = stored.bytes.slice(start, end + 1);
      headers.set('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      headers.set('Content-Length', String(slice.byteLength));
      return new Response(slice, { status: 206, headers });
    }

    headers.set('Content-Length', String(totalSize));
    return new Response(stored.bytes, { status: 200, headers });
  }
}

export interface TestDeliveryHarness {
  readonly app: ReturnType<typeof createDeliveryApp>;
  readonly env: DeliveryEnv;
  readonly d1: SqliteD1Database;
  readonly r2: PrivateMockR2;
  readonly logs: string[];
  readonly adminToken: string;
  readonly serviceKey: string;
  getNow: () => number;
  setNow: (ts: number) => void;
  advanceTimeMs: (deltaMs: number) => void;
}

export function createTestDeliveryHarness(initialNow = Date.UTC(2026, 11, 22, 12, 0, 0)): TestDeliveryHarness {
  let currentNow = initialNow;
  const d1 = new SqliteD1Database();
  const migrationSql = readFileSync(MIGRATION_0001_PATH, 'utf8');
  d1.sqlite.exec(migrationSql);

  const accessKeyId = 'AKIAXIAOMANREADONLY01';
  const secretAccessKey = 'xiaoman-r2-readonly-secret-key-for-sigv4-tests';
  const bucketName = 'xiaoman-artifacts-private';
  const r2 = new PrivateMockR2(bucketName, accessKeyId, secretAccessKey, () => currentNow);

  const logs: string[] = [];
  const adminToken = 'xm_admin_secret_token_2026_secure';
  const serviceKey = 'xm_service_agent_delivery_key_2026';

  const env: DeliveryEnv = {
    ARTIFACTS_BUCKET: r2.asR2Bucket(),
    DELIVERY_DB: d1 as unknown as D1Database,
    PUBLIC_DOWNLOAD_BASE_URL: 'https://download.xizimist.com',
    PRESIGN_TTL_SECONDS: '300',
    DEFAULT_FILE_TTL_SECONDS: '604800',
    TEMP_FILE_TTL_SECONDS: '86400',
    DEFAULT_SHARE_TTL_SECONDS: '86400',
    CLEANUP_GRACE_SECONDS: '300',
    RATE_LIMIT_MAX_PER_MINUTE: '120',
    R2_ACCOUNT_ID: 'cfacct1234567890abcdef',
    R2_BUCKET_NAME: bucketName,
    R2_ACCESS_KEY_ID: accessKeyId,
    R2_SECRET_ACCESS_KEY: secretAccessKey,
    DELIVERY_API_KEYS: serviceKey,
    DASHBOARD_ADMIN_TOKEN: adminToken,
    AUDIT_IP_SALT: 'unit-test-ip-salt-2026',
  };

  const app = createDeliveryApp({
    now: () => currentNow,
    logSink: (line) => logs.push(line),
  });

  return {
    app,
    env,
    d1,
    r2,
    logs,
    adminToken,
    serviceKey,
    getNow: () => currentNow,
    setNow: (ts: number) => {
      currentNow = ts;
    },
    advanceTimeMs: (deltaMs: number) => {
      currentNow += deltaMs;
    },
  };
}
