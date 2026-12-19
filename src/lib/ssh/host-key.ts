import type { SyncHostFingerprintVerifier } from "ssh2";

export function createHostKeyVerifier(expectedFingerprint?: string | null): {
  verifier: SyncHostFingerprintVerifier;
  getCaptured: () => string | null;
} {
  let capturedFingerprint: string | null = null;

  const verifier: SyncHostFingerprintVerifier = (fingerprint: string) => {
    if (!expectedFingerprint || fingerprint === expectedFingerprint) {
      capturedFingerprint = fingerprint;
      return true;
    }

    return false;
  };

  return {
    verifier,
    getCaptured: () => capturedFingerprint,
  };
}
