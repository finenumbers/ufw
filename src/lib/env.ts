import { createHash } from "crypto";

import { isProductionRuntime } from "@/lib/env-runtime";

const DEV_ENCRYPTION_SEED = "ufw-remote-manager-local-dev";
const DEV_AUTH_SEED = "ufw-remote-manager-local-dev";

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function decodeBase64Key(name: string, value: string): Buffer {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || !STRICT_BASE64_RE.test(trimmed)) {
    throw new Error(`${name} must be a 32-byte base64-encoded key`);
  }
  const key = Buffer.from(trimmed, "base64");
  if (key.length !== 32) {
    throw new Error(`${name} must be a 32-byte base64-encoded key`);
  }
  return key;
}

export function getAuthSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  if (secret) {
    return secret;
  }

  if (isProductionRuntime()) {
    throw new Error(
      "BETTER_AUTH_SECRET is required in production. Generate with: openssl rand -base64 32",
    );
  }

  const seed = process.env.DATABASE_URL ?? DEV_AUTH_SEED;
  return createHash("sha256").update(`auth:${seed}`).digest("base64");
}

export function getEncryptionKey(): Buffer {
  const keyBase64 = process.env.APP_ENCRYPTION_KEY;
  if (keyBase64) {
    return decodeBase64Key("APP_ENCRYPTION_KEY", keyBase64);
  }

  if (isProductionRuntime()) {
    throw new Error(
      "APP_ENCRYPTION_KEY is required in production. Generate with: openssl rand -base64 32",
    );
  }

  const seed = process.env.DATABASE_URL ?? DEV_ENCRYPTION_SEED;
  return createHash("sha256").update(seed).digest();
}
