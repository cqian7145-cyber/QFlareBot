import type { ArtifactFormat, ClientHint } from '../types';

const BASE64URL_ALPHABET = /^[A-Za-z0-9_-]{43,86}$/;

const MIME_BY_FORMAT: Readonly<Record<ArtifactFormat, string>> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  other: 'application/octet-stream',
};

export function toUint8Array(data: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof data === 'string') {
    return new TextEncoder().encode(data);
  }
  if (data instanceof Uint8Array) {
    return data;
  }
  return new Uint8Array(data);
}

export async function sha256Hex(data: string | Uint8Array | ArrayBuffer): Promise<string> {
  const bytes = toUint8Array(data);
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
  const normalized = b64.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Generates a cryptographically secure random share token (>= 256-bit entropy).
 * 32 bytes -> 43 Base64URL characters.
 */
export function generateCsprngToken(byteLength = 32): { token: string; tokenPrefix: string } {
  if (byteLength < 32) {
    throw new Error('Share token entropy must be at least 256 bits (32 bytes)');
  }
  const randomBytes = new Uint8Array(byteLength);
  crypto.getRandomValues(randomBytes);
  const token = base64UrlEncode(randomBytes);
  return {
    token,
    tokenPrefix: token.slice(0, 6),
  };
}

export function isValidShareTokenFormat(token: string): boolean {
  return typeof token === 'string' && BASE64URL_ALPHABET.test(token);
}

function constantTimeEqualFixedStrings(a: string, b: string): boolean {
  const aLen = a.length;
  const bLen = b.length;
  const maxLen = Math.max(aLen, bLen);
  let diff = aLen ^ bLen;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < aLen ? a.charCodeAt(i) : 0;
    const cb = i < bLen ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

/**
 * Constant-time string comparison resistant to length and prefix timing side-channels.
 */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  const hashMatch = constantTimeEqualFixedStrings(hashA, hashB);
  const rawMatch = constantTimeEqualFixedStrings(a, b);
  return hashMatch && rawMatch;
}

export async function hashClientIp(ip: string, salt = 'xiaoman-delivery-v1'): Promise<string> {
  const full = await sha256Hex(`${salt}:${ip || 'unknown'}`);
  return full.slice(0, 32);
}

/**
 * Redacts full share tokens in paths (/s/:token, /d/:token, /api/shares/:token)
 * and strips all query parameters so plaintext tokens or presigned URLs never leak to logs.
 */
export function redactSensitiveUrl(rawUrlOrPath: string): string {
  let pathname = rawUrlOrPath;
  try {
    if (rawUrlOrPath.startsWith('http://') || rawUrlOrPath.startsWith('https://')) {
      pathname = new URL(rawUrlOrPath).pathname;
    } else {
      const qIdx = rawUrlOrPath.indexOf('?');
      pathname = qIdx >= 0 ? rawUrlOrPath.slice(0, qIdx) : rawUrlOrPath;
    }
  } catch {
    const qIdx = rawUrlOrPath.indexOf('?');
    pathname = qIdx >= 0 ? rawUrlOrPath.slice(0, qIdx) : rawUrlOrPath;
  }

  return pathname
    .replace(/^\/(s|d)\/([^/]+)(\/.*)?$/, (_m, route: string, token: string) => {
      const hint = token.slice(0, 6);
      return `/${route}/[REDACTED:${hint}…]`;
    })
    .replace(/^\/api\/shares\/(?!id\/)([^/]+)(\/.*)?$/, (_m, token: string, suffix?: string) => {
      const hint = token.slice(0, 6);
      return `/api/shares/[REDACTED:${hint}…]${suffix ?? ''}`;
    });
}

export function sanitizeFilename(raw: string): string {
  const strippedPath = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  // Remove control chars, null bytes, and path traversal remnants
  const cleaned = strippedPath
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/^\.+$/, '')
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 240) : 'artifact.bin';
}

export function encodeRFC5987ValueChars(str: string): string {
  return encodeURIComponent(str).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Builds an RFC 6266 / RFC 5987 compliant Content-Disposition value supporting UTF-8 Chinese filenames
 * across Desktop Chrome/Edge/Safari, Windows QQ, and Mobile QQ WebViews.
 */
export function buildRfc5987ContentDisposition(
  rawFilename: string,
  disposition: 'attachment' | 'inline' = 'attachment'
): string {
  const safeName = sanitizeFilename(rawFilename);
  const asciiFallback = safeName
    .replace(/["\\]/g, '_')
    .replace(/[^\x20-\x7e]/g, '_');
  const utf8Encoded = encodeRFC5987ValueChars(safeName);
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

export function encodeS3Key(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function normalizeFormatAndMime(
  filename: string,
  providedFormat?: string,
  providedMime?: string
): { format: ArtifactFormat; mimeType: string } {
  const lower = filename.toLowerCase();
  const ext = lower.includes('.') ? (lower.split('.').pop() ?? '') : '';
  const candidate = (providedFormat ?? ext).toLowerCase();

  let format: ArtifactFormat = 'other';
  if (candidate === 'docx' || candidate === 'pdf' || candidate === 'pptx' || candidate === 'xlsx') {
    format = candidate;
  } else if (ext === 'docx' || ext === 'pdf' || ext === 'pptx' || ext === 'xlsx') {
    format = ext;
  }

  const trimmedMime = providedMime?.trim();
  const mimeType =
    trimmedMime && trimmedMime !== 'application/octet-stream'
      ? trimmedMime
      : MIME_BY_FORMAT[format];

  return { format, mimeType };
}

export function classifyClientHint(userAgent: string | undefined | null): ClientHint {
  if (!userAgent) return 'cli_or_bot';
  const ua = userAgent.toLowerCase();
  if (
    ua.includes('qqurlpreview') ||
    ua.includes('tencenttraveler') ||
    ua.includes('urlpreview') ||
    ua.includes('spider') ||
    ua.includes('bot/') ||
    ua.includes('crawler')
  ) {
    return 'qq_scanner';
  }
  if (ua.includes('mqqbrowser') || (ua.includes('qq/') && (ua.includes('mobile') || ua.includes('android') || ua.includes('iphone')))) {
    return 'qq_mobile';
  }
  if (ua.includes('qq/') || ua.includes('qqdownload') || ua.includes('pcqq')) {
    return 'qq_windows';
  }
  if (ua.includes('mozilla/') || ua.includes('chrome/') || ua.includes('safari/') || ua.includes('edg/')) {
    return 'browser';
  }
  return 'cli_or_bot';
}

export function generateEntityId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}
