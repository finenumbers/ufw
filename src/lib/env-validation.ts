import { decodeBase64Key } from "@/lib/env";
import { isProductionRuntime } from "@/lib/env-runtime";

const MIN_AUTH_SECRET_LENGTH = 32;

export function validateProductionEnv(): void {
  if (!isProductionRuntime()) {
    return;
  }

  const authSecret = process.env.BETTER_AUTH_SECRET?.trim();
  if (!authSecret) {
    throw new Error(
      "BETTER_AUTH_SECRET is required in production. Generate with: openssl rand -base64 32",
    );
  }

  if (authSecret.length < MIN_AUTH_SECRET_LENGTH) {
    throw new Error(
      `BETTER_AUTH_SECRET must be at least ${MIN_AUTH_SECRET_LENGTH} characters in production.`,
    );
  }

  const encryptionKey = process.env.APP_ENCRYPTION_KEY?.trim();
  if (!encryptionKey) {
    throw new Error(
      "APP_ENCRYPTION_KEY is required in production. Generate with: openssl rand -base64 32",
    );
  }

  decodeBase64Key("APP_ENCRYPTION_KEY", encryptionKey);

  const appUrl = process.env.APP_URL?.trim() || process.env.BETTER_AUTH_URL?.trim();
  if (!appUrl) {
    throw new Error(
      "APP_URL is required in production. Set it to the public HTTPS URL exposed by your reverse proxy.",
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(appUrl);
  } catch {
    throw new Error("APP_URL must be a valid absolute URL (e.g. https://ufw.example.com)");
  }

  if (parsedUrl.protocol !== "https:") {
    const host = parsedUrl.hostname.toLowerCase();
    const localDevHost = host === "localhost" || host === "127.0.0.1";
    if (!(parsedUrl.protocol === "http:" && localDevHost)) {
      throw new Error("APP_URL must use HTTPS in production");
    }
  }
}
