import { isIP } from "node:net";

type RateLimitOptions = {
  limit: number;
  windowMs: number;
};

type RateLimitResult = {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
};

type Bucket = {
  timestamps: number[];
  expiresAt: number;
};

const MAX_BUCKETS = 10_000;

const globalForRateLimit = globalThis as unknown as {
  __ufwRateLimitBuckets?: Map<string, Bucket>;
};

const buckets = (globalForRateLimit.__ufwRateLimitBuckets ??= new Map<string, Bucket>());

function pruneBucket(bucket: Bucket, windowMs: number, now: number): void {
  bucket.timestamps = bucket.timestamps.filter((timestamp) => now - timestamp < windowMs);
}

function evictBuckets(now: number): void {
  for (const [key, entry] of buckets) {
    if (entry.expiresAt <= now) {
      buckets.delete(key);
    }
  }

  while (buckets.size >= MAX_BUCKETS) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    buckets.delete(oldestKey);
  }
}

function syncBucket(key: string, bucket: Bucket, now: number): void {
  if (bucket.timestamps.length === 0) {
    buckets.delete(key);
    return;
  }

  if (buckets.has(key)) {
    buckets.delete(key);
  } else if (buckets.size >= MAX_BUCKETS) {
    evictBuckets(now);
  }

  buckets.set(key, bucket);
}

export function assertRateLimit(key: string, options: RateLimitOptions): RateLimitResult {
  const now = Date.now();
  const bucket = buckets.get(key) ?? { timestamps: [], expiresAt: now + options.windowMs };
  pruneBucket(bucket, options.windowMs, now);

  if (bucket.timestamps.length >= options.limit) {
    const oldest = bucket.timestamps[0] ?? now;
    bucket.expiresAt = oldest + options.windowMs;
    syncBucket(key, bucket, now);
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.max(0, options.windowMs - (now - oldest)),
    };
  }

  bucket.timestamps.push(now);
  bucket.expiresAt = now + options.windowMs;
  syncBucket(key, bucket, now);

  return {
    allowed: true,
    remaining: options.limit - bucket.timestamps.length,
    retryAfterMs: 0,
  };
}

export function getClientIp(headerStore: Headers): string {
  if (process.env.TRUST_PROXY !== "1") {
    return "direct";
  }

  const realIp = headerStore.get("x-real-ip")?.trim();
  if (realIp && isIP(realIp) !== 0) {
    return realIp;
  }

  const forwarded = headerStore.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded.split(",");
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const candidate = parts[i]?.trim();
      if (candidate && isIP(candidate) !== 0) {
        return candidate;
      }
    }
  }

  return "unknown";
}
