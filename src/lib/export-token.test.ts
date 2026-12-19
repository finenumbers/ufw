import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import { getAuthSecret } from "@/lib/env";
import { createExportToken, verifyExportToken } from "@/lib/export-token";

test("createExportToken verifies once for same user and rejects replay", () => {
  const userId = "user-123";
  const token = createExportToken(userId);

  assert.equal(verifyExportToken(token, "other-user"), false);
  assert.equal(verifyExportToken(token, userId), true);
  assert.equal(verifyExportToken(token, userId), false);
});

test("verifyExportToken rejects tampered token", () => {
  const token = createExportToken("user-123");
  const tampered = token.slice(0, -2) + (token.endsWith("A") ? "B" : "A");
  assert.equal(verifyExportToken(tampered, "user-123"), false);
});

test("verifyExportToken enforces domain separation and payload structure", () => {
  const userId = "user-123";
  const expiresAt = Date.now() + 60_000;

  const legacyPayload = `${userId}:${expiresAt}`;
  const legacySig = createHmac("sha256", getAuthSecret()).update(legacyPayload).digest("hex");
  const legacyToken = Buffer.from(`${legacyPayload}:${legacySig}`).toString("base64url");
  assert.equal(verifyExportToken(legacyToken, userId), false);

  const wrongDomainPayload = `other-domain:${userId}:nonce123:${expiresAt}`;
  const wrongDomainSig = createHmac("sha256", getAuthSecret())
    .update(wrongDomainPayload)
    .digest("hex");
  const wrongDomainToken = Buffer.from(`${wrongDomainPayload}:${wrongDomainSig}`).toString(
    "base64url",
  );
  assert.equal(verifyExportToken(wrongDomainToken, userId), false);
});
