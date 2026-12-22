import type { MiddlewareHandler } from 'hono';
import {
  DeliveryAppError,
  type AuthPrincipal,
  type DeliveryEnv,
  type DeliveryVariables,
} from '../types';
import { extractClientIp } from '../services/audit-service';
import {
  constantTimeEqual,
  hashClientIp,
  redactSensitiveUrl,
} from '../utils/crypto';

/**
 * Assigns a correlation X-Request-Id and logs request metadata with strict token/query redaction.
 * Replaces Hono's built-in logger() which would otherwise print plaintext `/s/:token` and `/d/:token`.
 */
export function redactedRequestLogger(
  sink: (line: string) => void = (line) => console.log(line)
): MiddlewareHandler<{ Bindings: DeliveryEnv; Variables: DeliveryVariables }> {
  return async (c, next) => {
    const incomingId = c.req.header('X-Request-Id');
    const requestId =
      incomingId && /^[\w-]{1,128}$/.test(incomingId) ? incomingId : crypto.randomUUID();
    c.set('requestId', requestId);
    c.header('X-Request-Id', requestId);

    const started = Date.now();
    const safePath = redactSensitiveUrl(c.req.url);

    try {
      await next();
    } finally {
      const durationMs = Date.now() - started;
      const status = c.res?.status ?? 500;
      sink(
        JSON.stringify({
          type: 'delivery.access',
          requestId,
          method: c.req.method,
          path: safePath,
          status,
          durationMs,
        })
      );
    }
  };
}

/**
 * Authenticates Management API calls (`/api/*`, excluding `/api/health`) using constant-time
 * comparison against `DASHBOARD_ADMIN_TOKEN` and `DELIVERY_API_KEYS`.
 */
export function apiAuthMiddleware(): MiddlewareHandler<{
  Bindings: DeliveryEnv;
  Variables: DeliveryVariables;
}> {
  return async (c, next) => {
    if (c.req.path === '/api/health') {
      return next();
    }

    const authHeader = c.req.header('Authorization') ?? '';
    const match = authHeader.match(/^Bearer\s+([^\s]+)$/i);
    if (!match) {
      throw new DeliveryAppError(401, 'UNAUTHORIZED', '缺少有效的 Bearer 访问凭证');
    }

    const providedToken = match[1];
    const adminToken = c.env.DASHBOARD_ADMIN_TOKEN?.trim() ?? '';
    const serviceKeys = (c.env.DELIVERY_API_KEYS ?? '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);

    if (!adminToken && serviceKeys.length === 0) {
      throw new DeliveryAppError(
        500,
        'INTERNAL_ERROR',
        'Delivery Worker 未配置访问密钥 (DELIVERY_API_KEYS / DASHBOARD_ADMIN_TOKEN)',
        { expose: false }
      );
    }

    const requestedOwner = c.req.header('X-Owner-Id')?.trim() || null;

    if (adminToken && (await constantTimeEqual(providedToken, adminToken))) {
      const principal: AuthPrincipal = {
        role: 'admin',
        ownerId: requestedOwner,
      };
      c.set('principal', principal);
      return next();
    }

    let matchedServiceKey = false;
    for (const key of serviceKeys) {
      if (await constantTimeEqual(providedToken, key)) {
        matchedServiceKey = true;
      }
    }

    if (!matchedServiceKey) {
      throw new DeliveryAppError(401, 'UNAUTHORIZED', '访问凭证无效或已失效');
    }

    const principal: AuthPrincipal = {
      role: 'service',
      ownerId: requestedOwner,
    };
    c.set('principal', principal);
    return next();
  };
}

interface RateBucket {
  windowStart: number;
  count: number;
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, RateBucket>();

  check(key: string, maxPerMinute: number, now = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
    const windowMs = 60_000;
    if (this.buckets.size > 4096) {
      for (const [k, v] of this.buckets) {
        if (now - v.windowStart >= windowMs) {
          this.buckets.delete(k);
        }
      }
    }

    const existing = this.buckets.get(key);
    if (!existing || now - existing.windowStart >= windowMs) {
      this.buckets.set(key, { windowStart: now, count: 1 });
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (existing.count >= maxPerMinute) {
      const remainingMs = Math.max(1000, windowMs - (now - existing.windowStart));
      return { allowed: false, retryAfterSeconds: Math.ceil(remainingMs / 1000) };
    }

    existing.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

export function publicRateLimitMiddleware(
  limiter: SlidingWindowRateLimiter
): MiddlewareHandler<{ Bindings: DeliveryEnv; Variables: DeliveryVariables }> {
  return async (c, next) => {
    const maxPerMinute = Math.max(
      5,
      Number.parseInt(c.env.RATE_LIMIT_MAX_PER_MINUTE ?? '60', 10) || 60
    );
    const ip = extractClientIp(c.req.raw);
    const ipHash = await hashClientIp(ip, c.env.AUDIT_IP_SALT ?? 'xiaoman-delivery-v1');
    const verdict = limiter.check(`${ipHash}:${c.req.method === 'HEAD' ? 'head' : 'get'}`, maxPerMinute);

    if (!verdict.allowed) {
      c.header('Retry-After', String(verdict.retryAfterSeconds));
      throw new DeliveryAppError(429, 'RATE_LIMITED', '访问频率过高，请稍后再试');
    }

    return next();
  };
}
