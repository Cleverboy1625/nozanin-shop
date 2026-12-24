import type { MiddlewareHandler } from "hono";
import type { AppEnv, AppVariables } from "./types";

interface Bucket {
  count: number;
  resetAt: number;
}

interface LimitRule {
  id: string;
  limit: number;
  windowMs: number;
  match: (method: string, path: string) => boolean;
}

/**
 * Zero-cost edge rate limiter for Cloudflare Workers (no paid WAF/KV plan needed).
 * Protects sensitive write/abuse endpoints (orders, reviews, chat, uploads, reverse-geo)
 * and enforces a global per-IP API burst ceiling while staying transparent to normal shoppers.
 */
const RULES: LimitRule[] = [
  {
    id: "orders_create",
    limit: 12,
    windowMs: 60_000,
    match: (m, p) => m === "POST" && p === "/api/orders",
  },
  {
    id: "reviews_write",
    limit: 10,
    windowMs: 60_000,
    match: (m, p) => m === "POST" && (/^\/api\/products\/[^/]+\/(reviews|rating)$/.test(p)),
  },
  {
    id: "chat_write",
    limit: 30,
    windowMs: 60_000,
    match: (m, p) => m === "POST" && p.startsWith("/api/chat/threads"),
  },
  {
    id: "media_upload",
    limit: 15,
    windowMs: 60_000,
    match: (m, p) => m === "POST" && (p === "/api/users/me/avatar" || p === "/api/products/upload-image"),
  },
  {
    id: "geo_reverse",
    limit: 20,
    windowMs: 60_000,
    match: (m, p) => m === "GET" && p === "/api/geo/reverse",
  },
  {
    id: "api_global",
    limit: 180,
    windowMs: 60_000,
    match: (_m, p) => p.startsWith("/api/") && p !== "/api/health",
  },
];

const buckets = new Map<string, Bucket>();
let opsCounter = 0;

function cleanupExpired(now: number) {
  if (buckets.size < 2000 && opsCounter % 200 !== 0) return;
  for (const [key, b] of buckets.entries()) {
    if (b.resetAt <= now) buckets.delete(key);
  }
}

export function resetRateLimitBuckets() {
  buckets.clear();
  opsCounter = 0;
}

export function checkRateLimit(
  clientKey: string,
  method: string,
  path: string,
  now = Date.now(),
): { allowed: boolean; limit: number; remaining: number; resetSec: number; ruleId?: string } {
  opsCounter++;
  cleanupExpired(now);

  let strictestRemaining = Number.POSITIVE_INFINITY;
  let strictestLimit = 180;
  let strictestResetSec = 60;

  for (const rule of RULES) {
    if (!rule.match(method, path)) continue;
    const key = `${rule.id}:${clientKey}`;
    let b = buckets.get(key);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + rule.windowMs };
      buckets.set(key, b);
    }
    b.count++;
    const remaining = Math.max(0, rule.limit - b.count);
    const resetSec = Math.max(1, Math.ceil((b.resetAt - now) / 1000));

    if (b.count > rule.limit) {
      return { allowed: false, limit: rule.limit, remaining: 0, resetSec, ruleId: rule.id };
    }
    if (remaining < strictestRemaining) {
      strictestRemaining = remaining;
      strictestLimit = rule.limit;
      strictestResetSec = resetSec;
    }
  }

  return {
    allowed: true,
    limit: strictestLimit,
    remaining: Number.isFinite(strictestRemaining) ? strictestRemaining : strictestLimit,
    resetSec: strictestResetSec,
  };
}

export const securityAndRateLimitMiddleware: MiddlewareHandler<{ Bindings: AppEnv; Variables: AppVariables }> = async (
  c,
  next,
) => {
  const path = new URL(c.req.url).pathname;
  const method = c.req.method.toUpperCase();

  // Standard hardening security headers (compatible with Telegram Mini App WebView)
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  c.header("Permissions-Policy", "geolocation=(self), camera=(self), microphone=()");

  // Skip rate limiting on health probes & OPTIONS preflight
  if (method !== "OPTIONS" && path.startsWith("/api/") && path !== "/api/health") {
    const ip =
      c.req.header("cf-connecting-ip") ||
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
      "local";
    const res = checkRateLimit(ip, method, path);
    if (!res.allowed) {
      c.header("Retry-After", String(res.resetSec));
      c.header("X-RateLimit-Limit", String(res.limit));
      c.header("X-RateLimit-Remaining", "0");
      return c.json(
        {
          detail: `Juda ko‘p so‘rov yuborildi. Iltimos, ${res.resetSec} soniyadan so‘ng qayta urinib ko‘ring.`,
          retry_after: res.resetSec,
        },
        429,
      );
    }
    await next();
    c.header("X-RateLimit-Limit", String(res.limit));
    c.header("X-RateLimit-Remaining", String(res.remaining));
  } else {
    await next();
  }
};
