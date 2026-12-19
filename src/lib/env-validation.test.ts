import assert from "node:assert/strict";
import test from "node:test";

import { validateProductionEnv } from "@/lib/env-validation";

const REQUIRED_ENV = {
  BETTER_AUTH_SECRET: "test-auth-secret-with-enough-length",
  APP_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  APP_URL: "https://ufw.example.com",
};

function withProductionEnv(
  overrides: Record<string, string | undefined>,
  fn: () => void,
): void {
  const env = process.env as Record<string, string | undefined>;
  const previousNodeEnv = env.NODE_ENV;
  const previousKeys = Object.keys({ ...REQUIRED_ENV, ...overrides });
  const saved: Record<string, string | undefined> = {};

  for (const key of previousKeys) {
    saved[key] = env[key];
  }

  env.NODE_ENV = "production";
  for (const [key, value] of Object.entries({ ...REQUIRED_ENV, ...overrides })) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  try {
    fn();
  } finally {
    if (previousNodeEnv === undefined) {
      delete env.NODE_ENV;
    } else {
      env.NODE_ENV = previousNodeEnv;
    }
    for (const key of previousKeys) {
      if (saved[key] === undefined) {
        delete env[key];
      } else {
        env[key] = saved[key];
      }
    }
  }
}

test("validateProductionEnv accepts HTTPS APP_URL and long auth secret", () => {
  withProductionEnv({}, () => {
    assert.doesNotThrow(() => validateProductionEnv());
  });
});

test("validateProductionEnv rejects HTTP APP_URL in production", () => {
  withProductionEnv({ APP_URL: "http://ufw.example.com" }, () => {
    assert.throws(() => validateProductionEnv(), /HTTPS/);
  });
});

test("validateProductionEnv allows HTTP APP_URL on localhost for docker dev and CI", () => {
  withProductionEnv({ APP_URL: "http://localhost:8088" }, () => {
    assert.doesNotThrow(() => validateProductionEnv());
  });
});

test("validateProductionEnv rejects short BETTER_AUTH_SECRET", () => {
  withProductionEnv({ BETTER_AUTH_SECRET: "short" }, () => {
    assert.throws(() => validateProductionEnv(), /BETTER_AUTH_SECRET must be at least/);
  });
});

test("validateProductionEnv trims BETTER_AUTH_SECRET and rejects whitespace-padded secrets", () => {
  withProductionEnv({ BETTER_AUTH_SECRET: "   short   ".padEnd(40, " ") }, () => {
    assert.throws(() => validateProductionEnv(), /BETTER_AUTH_SECRET must be at least/);
  });
});

test("validateProductionEnv rejects non-base64 characters in APP_ENCRYPTION_KEY", () => {
  withProductionEnv(
    { APP_ENCRYPTION_KEY: "AAAA!AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
    () => {
      assert.throws(() => validateProductionEnv(), /32-byte base64-encoded key/);
    },
  );
});

test("validateProductionEnv allows only http/https protocols on localhost", () => {
  withProductionEnv({ APP_URL: "http://127.0.0.1:8088" }, () => {
    assert.doesNotThrow(() => validateProductionEnv());
  });
  withProductionEnv({ APP_URL: "ftp://localhost:8088" }, () => {
    assert.throws(() => validateProductionEnv(), /HTTPS/);
  });
  withProductionEnv({ APP_URL: "javascript://localhost" }, () => {
    assert.throws(() => validateProductionEnv(), /HTTPS/);
  });
});
