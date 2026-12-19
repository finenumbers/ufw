import assert from "node:assert/strict";
import test from "node:test";

import { assertRateLimit, getClientIp } from "@/lib/rate-limit";

function withTrustProxy(value: string | undefined, fn: () => void): void {
  const previous = process.env.TRUST_PROXY;
  if (value === undefined) {
    delete process.env.TRUST_PROXY;
  } else {
    process.env.TRUST_PROXY = value;
  }

  try {
    fn();
  } finally {
    if (previous === undefined) {
      delete process.env.TRUST_PROXY;
    } else {
      process.env.TRUST_PROXY = previous;
    }
  }
}

test("getClientIp ignores forwarded headers unless TRUST_PROXY=1", () => {
  withTrustProxy(undefined, () => {
    const headers = new Headers({
      "x-forwarded-for": "203.0.113.10, 10.0.0.1",
      "x-real-ip": "203.0.113.10",
    });

    assert.equal(getClientIp(headers), "direct");
  });
});

test("getClientIp prefers valid x-real-ip when TRUST_PROXY=1", () => {
  withTrustProxy("1", () => {
    const headers = new Headers({
      "x-forwarded-for": "198.51.100.5, 203.0.113.10",
      "x-real-ip": "203.0.113.20",
    });
    assert.equal(getClientIp(headers), "203.0.113.20");
  });
});

test("getClientIp picks rightmost valid IP from x-forwarded-for when TRUST_PROXY=1", () => {
  withTrustProxy("1", () => {
    const headers = new Headers({
      "x-forwarded-for": "1.2.3.4, 203.0.113.10",
    });
    assert.equal(getClientIp(headers), "203.0.113.10");

    const invalidHeaders = new Headers({
      "x-real-ip": "not-an-ip",
      "x-forwarded-for": "spoofed, garbage",
    });
    assert.equal(getClientIp(invalidHeaders), "unknown");
  });
});

test("assertRateLimit caps total buckets on globalThis", () => {
  const store = (globalThis as unknown as { __ufwRateLimitBuckets?: Map<string, unknown> })
    .__ufwRateLimitBuckets;
  store?.clear();

  for (let i = 0; i < 10_050; i += 1) {
    assertRateLimit(`cap-test-${i}`, { limit: 2, windowMs: 60_000 });
  }

  assert.ok(store);
  assert.ok(store.size <= 10_000);

  const hit1 = assertRateLimit("cap-test-fresh", { limit: 1, windowMs: 60_000 });
  const hit2 = assertRateLimit("cap-test-fresh", { limit: 1, windowMs: 60_000 });
  assert.equal(hit1.allowed, true);
  assert.equal(hit2.allowed, false);
  store.clear();
});
