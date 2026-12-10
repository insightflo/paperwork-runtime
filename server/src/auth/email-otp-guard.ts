import type { Request, RequestHandler, Response } from "express";

type CreateEmailOtpGuardOptions = {
  windowMs?: number;
  maxAttempts?: number;
};

const SEND_PATH = "/api/auth/email-otp/send-verification-otp";
const SIGN_IN_PATH = "/api/auth/sign-in/email-otp";
const MAX_BUCKETS = 10_000;

type BucketKey = "send" | "sign-in";

function requestPath(req: Request): string {
  const rawPath = (req.originalUrl || req.url).split("?", 1)[0] ?? "";
  const normalized = rawPath.replace(/\/+/g, "/").toLowerCase();
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

function invalid(res: Response, message: string): void {
  res.status(400).json({ error: message });
}

function normalizedEmail(req: Request): string | null {
  const email = (req.body as { email?: unknown } | undefined)?.email;
  if (typeof email !== "string" || !email.trim()) return null;
  return email.trim().toLowerCase();
}

function scrubOtp(req: Request): void {
  const body = req.body as Record<string, unknown> | undefined;
  if (body && typeof body.otp === "string") body.otp = "[REDACTED]";
}

export function createEmailOtpGuardMiddleware({
  windowMs = 15 * 60_000,
  maxAttempts = 5,
}: CreateEmailOtpGuardOptions = {}): RequestHandler {
  const buckets = new Map<string, number[]>();

  function prune(key: string, now: number): number[] {
    const cutoff = now - windowMs;
    const active = (buckets.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
    if (active.length > 0) buckets.set(key, active);
    else buckets.delete(key);
    return active;
  }

  function pruneExpiredBuckets(now: number): void {
    const cutoff = now - windowMs;
    for (const [candidate, timestamps] of buckets) {
      if (!timestamps.length || timestamps[timestamps.length - 1]! <= cutoff) buckets.delete(candidate);
    }
  }

  function evictOldestBucket(): boolean {
    let oldestKey: string | null = null;
    let oldestSeen = Number.POSITIVE_INFINITY;
    for (const [candidate, timestamps] of buckets) {
      const latest = timestamps[timestamps.length - 1] ?? 0;
      if (latest < oldestSeen) {
        oldestKey = candidate;
        oldestSeen = latest;
      }
    }
    if (oldestKey === null) return false;
    buckets.delete(oldestKey);
    return true;
  }

  function makeRoomForNewBucket(now: number): void {
    if (buckets.size < MAX_BUCKETS) return;
    pruneExpiredBuckets(now);
    while (buckets.size >= MAX_BUCKETS) {
      if (!evictOldestBucket()) break;
    }
  }

  return (req, res, next) => {
    const path = requestPath(req);
    const bucket: BucketKey | null = path === SEND_PATH ? "send" : path === SIGN_IN_PATH ? "sign-in" : null;
    if (!bucket) {
      next();
      return;
    }

    const email = normalizedEmail(req);
    if (!email) {
      scrubOtp(req);
      invalid(res, "A non-empty email address is required");
      return;
    }
    if (bucket === "send" && (req.body as { type?: unknown } | undefined)?.type !== "sign-in") {
      invalid(res, "Email OTP type must be sign-in");
      return;
    }

    const key = `${bucket}:${email}`;
    const now = Date.now();
    const active = prune(key, now);
    if (active.length >= maxAttempts) {
      scrubOtp(req);
      const retryAfterSeconds = Math.max(1, Math.ceil((active[0]! + windowMs - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSeconds));
      res.status(429).json({
        error: "Too many requests. Please try again later.",
        retryAfterSeconds,
      });
      return;
    }

    if (!buckets.has(key)) makeRoomForNewBucket(now);
    active.push(now);
    buckets.set(key, active);
    next();
  };
}
