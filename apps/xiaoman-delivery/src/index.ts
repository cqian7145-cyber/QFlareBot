import { Hono } from 'hono';
import { cors } from 'hono/cors';
import {
  DeliveryAppError,
  type DeliveryEnv,
  type DeliveryVariables,
} from './types';
import {
  apiAuthMiddleware,
  publicRateLimitMiddleware,
  redactedRequestLogger,
  SlidingWindowRateLimiter,
} from './middleware/security';
import { FileRepository } from './repositories/file-repository';
import { createApiRouter } from './routes/api';
import { createPublicDownloadRouter } from './routes/public-download';
import { AuditService } from './services/audit-service';
import {
  DEFAULT_CLEANUP_GRACE_MS,
  ExpirationService,
} from './services/expiration-service';
import {
  DEFAULT_SHARE_TTL_SECONDS,
  ShareService,
} from './services/share-service';
import { TokenService } from './services/token-service';
import {
  R2StorageAdapter,
  type StorageAdapter,
} from './storage/storage-adapter';
import { renderDashboardHtml } from './ui/dashboard';

export interface CreateDeliveryAppOptions {
  readonly storageAdapterFactory?: (env: DeliveryEnv) => StorageAdapter;
  readonly logSink?: (line: string) => void;
  readonly now?: () => number;
  readonly rateLimiter?: SlidingWindowRateLimiter;
}

export function buildDefaultStorageAdapter(env: DeliveryEnv): StorageAdapter {
  return new R2StorageAdapter({
    bucketBinding: env.ARTIFACTS_BUCKET,
    bucketName: env.R2_BUCKET_NAME ?? 'xiaoman-artifacts-private',
    accountId: env.R2_ACCOUNT_ID ?? '',
    accessKeyId: env.R2_ACCESS_KEY_ID ?? '',
    secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? '',
    s3EndpointOverride: env.R2_S3_ENDPOINT_OVERRIDE,
    defaultPresignTtlSeconds:
      Number.parseInt(env.PRESIGN_TTL_SECONDS ?? '300', 10) || 300,
  });
}

export function buildExpirationService(
  env: DeliveryEnv,
  storageAdapterFactory: (e: DeliveryEnv) => StorageAdapter = buildDefaultStorageAdapter
): ExpirationService {
  const graceSeconds = Number.parseInt(env.CLEANUP_GRACE_SECONDS ?? '300', 10);
  const graceMs = Number.isFinite(graceSeconds) && graceSeconds >= 0 ? graceSeconds * 1000 : DEFAULT_CLEANUP_GRACE_MS;
  return new ExpirationService(env.DELIVERY_DB, storageAdapterFactory(env), graceMs);
}

export function createDeliveryApp(options?: CreateDeliveryAppOptions): Hono<{
  Bindings: DeliveryEnv;
  Variables: DeliveryVariables;
}> {
  const app = new Hono<{ Bindings: DeliveryEnv; Variables: DeliveryVariables }>();
  const getStorageAdapter = options?.storageAdapterFactory ?? buildDefaultStorageAdapter;
  const rateLimiter = options?.rateLimiter ?? new SlidingWindowRateLimiter();
  const getNow = options?.now ?? (() => Date.now());

  const getFileRepository = (env: DeliveryEnv) => new FileRepository(env.DELIVERY_DB);
  const getTokenService = (env: DeliveryEnv) =>
    new TokenService(env.PUBLIC_DOWNLOAD_BASE_URL ?? 'https://download.xizimist.com');
  const getShareService = (env: DeliveryEnv) => {
    const defaultShareTtl =
      Number.parseInt(env.DEFAULT_SHARE_TTL_SECONDS ?? '', 10) || DEFAULT_SHARE_TTL_SECONDS;
    return new ShareService(
      env.DELIVERY_DB,
      getTokenService(env),
      getStorageAdapter(env),
      defaultShareTtl
    );
  };
  const getAuditService = (env: DeliveryEnv) =>
    new AuditService(env.DELIVERY_DB, env.AUDIT_IP_SALT ?? 'xiaoman-delivery-v1');
  const getExpirationService = (env: DeliveryEnv) =>
    buildExpirationService(env, getStorageAdapter);

  // 1. Token-redacted structured request logger & X-Request-Id correlation
  app.use('*', redactedRequestLogger(options?.logSink));

  // 2. Scoped CORS on Management API
  app.use(
    '/api/*',
    cors({
      origin: (origin) => origin || '*',
      allowMethods: ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: [
        'Authorization',
        'Content-Type',
        'X-Owner-Id',
        'X-File-Name',
        'X-Content-Sha256',
        'X-Storage-Category',
        'X-Conversation-Id',
        'X-Task-Id',
        'X-Source-Channel',
        'X-Auto-Share',
        'X-Request-Id',
      ],
      exposeHeaders: ['X-Request-Id', 'Retry-After'],
      maxAge: 86400,
    })
  );

  // 3. Authentication guard on Management API (`/api/*`)
  app.use('/api/*', apiAuthMiddleware());

  // 4. Sliding-window rate limit on public download & share landing endpoints
  app.use('/s/*', publicRateLimitMiddleware(rateLimiter));
  app.use('/d/*', publicRateLimitMiddleware(rateLimiter));

  // 5. Mount Management API (`/api/*`)
  app.route(
    '/api',
    createApiRouter({
      getStorageAdapter,
      getFileRepository,
      getShareService,
      getExpirationService,
      now: getNow,
    })
  );

  // 6. Mount Public User Download & Preview Landing Endpoints (`/s/:token`, `/d/:token`)
  app.route(
    '/',
    createPublicDownloadRouter({
      getShareService,
      getAuditService,
      now: getNow,
    })
  );

  // 7. Mount Responsive Xiaoman File Center Dashboard (`/dashboard` and `/`)
  const serveDashboard = (c: { env: DeliveryEnv }) => {
    const html = renderDashboardHtml(
      c.env.PUBLIC_DOWNLOAD_BASE_URL ?? 'https://download.xizimist.com'
    );
    return new Response(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-cache',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  };

  app.get('/dashboard', serveDashboard);
  app.get('/', serveDashboard);

  // 8. Unified Error Boundary (never leaks stack traces or tokens)
  app.onError((err, c) => {
    const requestId = c.get('requestId');
    if (err instanceof DeliveryAppError) {
      return c.json(
        {
          ok: false,
          code: err.code,
          message: err.expose ? err.message : '服务内部错误',
          requestId,
        },
        err.status as 400
      );
    }

    console.error('[DeliveryWorker] Unhandled error:', err instanceof Error ? err.message : 'unknown');
    return c.json(
      {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: '服务内部错误',
        requestId,
      },
      500
    );
  });

  app.notFound((c) => {
    return c.json(
      {
        ok: false,
        code: 'NOT_FOUND',
        message: '未找到请求的接口或页面',
        requestId: c.get('requestId'),
      },
      404
    );
  });

  return app;
}

const defaultApp = createDeliveryApp();

export default {
  fetch(request: Request, env: DeliveryEnv, ctx: ExecutionContext): Response | Promise<Response> {
    return defaultApp.fetch(request, env, ctx);
  },

  async scheduled(_controller: ScheduledController, env: DeliveryEnv, ctx: ExecutionContext): Promise<void> {
    const expiryService = buildExpirationService(env);
    ctx.waitUntil(
      expiryService.runCleanup().catch((err) => {
        console.error(
          '[DeliveryWorker.scheduled] Lifecycle cleanup failed:',
          err instanceof Error ? err.message : 'unknown'
        );
      })
    );
  },
};

export * from './types';
export * from './storage/storage-adapter';
export * from './repositories/file-repository';
export * from './services/token-service';
export * from './services/share-service';
export * from './services/audit-service';
export * from './services/expiration-service';
