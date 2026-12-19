import { createHmac, randomBytes, timingSafeEqual } from "crypto";

import { getAuthSecret } from "@/lib/env";

const EXPORT_TOKEN_TTL_MS = 60_000;
const EXPORT_TOKEN_DOMAIN = "config-export";
const MAX_PENDING_TOKENS = 1_000;

type PendingToken = {
  userId: string;
  expiresAt: number;
};

const globalForExportTokens = globalThis as unknown as {
  __ufwExportTokens?: Map<string, PendingToken>;
};

const pendingTokens = (globalForExportTokens.__ufwExportTokens ??= new Map<string, PendingToken>());

function prunePendingTokens(now: number): void {
  for (const [nonce, entry] of pendingTokens) {
    if (entry.expiresAt < now) {
      pendingTokens.delete(nonce);
    }
  }

  while (pendingTokens.size >= MAX_PENDING_TOKENS) {
    const oldest = pendingTokens.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    pendingTokens.delete(oldest);
  }
}

function signPayload(payload: string): string {
  return createHmac("sha256", getAuthSecret()).update(payload).digest("hex");
}

export function createExportToken(userId: string): string {
  const now = Date.now();
  const expiresAt = now + EXPORT_TOKEN_TTL_MS;
  const nonce = randomBytes(16).toString("hex");

  prunePendingTokens(now);
  pendingTokens.set(nonce, { userId, expiresAt });

  const payload = `${EXPORT_TOKEN_DOMAIN}:${userId}:${nonce}:${expiresAt}`;
  const signature = signPayload(payload);
  return Buffer.from(`${payload}:${signature}`).toString("base64url");
}

export function verifyExportToken(token: string, userId: string): boolean {
  try {
    const decoded = Buffer.from(token, "base64url").toString("utf8");
    const lastColon = decoded.lastIndexOf(":");
    if (lastColon <= 0) {
      return false;
    }

    const payload = decoded.slice(0, lastColon);
    const signature = decoded.slice(lastColon + 1);
    const expected = signPayload(payload);

    const signatureBuffer = Buffer.from(signature, "utf8");
    const expectedBuffer = Buffer.from(expected, "utf8");
    if (
      signatureBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(signatureBuffer, expectedBuffer)
    ) {
      return false;
    }

    const parts = payload.split(":");
    if (parts.length !== 4) {
      return false;
    }

    const [domain, tokenUserId, nonce, expiresAtRaw] = parts;
    if (domain !== EXPORT_TOKEN_DOMAIN || tokenUserId !== userId || !nonce) {
      return false;
    }

    const expiresAt = Number(expiresAtRaw);
    const now = Date.now();
    if (!Number.isFinite(expiresAt) || expiresAt < now) {
      pendingTokens.delete(nonce);
      return false;
    }

    const entry = pendingTokens.get(nonce);
    if (!entry || entry.userId !== userId || entry.expiresAt < now) {
      pendingTokens.delete(nonce);
      return false;
    }

    pendingTokens.delete(nonce);
    return true;
  } catch {
    return false;
  }
}
