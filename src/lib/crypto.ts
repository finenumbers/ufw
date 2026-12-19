import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

import { getEncryptionKey } from "@/lib/env";

export type CredentialPayload = {
  password?: string;
  privateKey?: string;
  passphrase?: string;
};

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const SUPPORTED_KEY_VERSION = 1;

export type EncryptedBlob = {
  encryptedData: string;
  iv: string;
  authTag: string;
  keyVersion: number;
};

export function encryptUtf8(plaintext: string): EncryptedBlob {
  const key = getEncryptionKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    encryptedData: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    keyVersion: SUPPORTED_KEY_VERSION,
  };
}

export function decryptUtf8(blob: EncryptedBlob): string {
  if (blob.keyVersion !== SUPPORTED_KEY_VERSION) {
    throw new Error(`Unsupported encryption key version: ${blob.keyVersion}`);
  }

  const key = getEncryptionKey();
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(blob.iv, "base64"));
  decipher.setAuthTag(Buffer.from(blob.authTag, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(blob.encryptedData, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export function encryptCredential(payload: CredentialPayload): EncryptedBlob {
  return encryptUtf8(JSON.stringify(payload));
}

export function decryptCredential(blob: EncryptedBlob): CredentialPayload {
  return JSON.parse(decryptUtf8(blob)) as CredentialPayload;
}
