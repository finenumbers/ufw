import assert from "node:assert/strict";
import test from "node:test";

import { decryptCredential, decryptUtf8, encryptCredential, encryptUtf8 } from "@/lib/crypto";

test("encryptUtf8 and decryptUtf8 roundtrip plaintext", () => {
  const blob = encryptUtf8("secret-wireguard-key");
  assert.equal(blob.keyVersion, 1);
  assert.equal(decryptUtf8(blob), "secret-wireguard-key");
});

test("encryptCredential and decryptCredential roundtrip payload", () => {
  const blob = encryptCredential({ password: "s3cr3t", passphrase: "pass" });
  assert.deepEqual(decryptCredential(blob), { password: "s3cr3t", passphrase: "pass" });
});

test("decryptUtf8 rejects unsupported keyVersion", () => {
  const blob = encryptUtf8("hello");
  assert.throws(
    () => decryptUtf8({ ...blob, keyVersion: 2 }),
    /Unsupported encryption key version/,
  );
  assert.throws(
    () => decryptCredential({ ...blob, keyVersion: 0 }),
    /Unsupported encryption key version/,
  );
});
