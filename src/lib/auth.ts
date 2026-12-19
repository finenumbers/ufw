import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";

import { getPublicAppUrl } from "@/lib/app-url";
import { db } from "@/lib/db";
import { getAuthSecret } from "@/lib/env";
import { createAuditEvent } from "@/server/services/audit.service";

const trustProxy = process.env.TRUST_PROXY === "1";

export const auth = betterAuth({
  baseURL: getPublicAppUrl(),
  secret: getAuthSecret(),
  database: prismaAdapter(db, {
    provider: "postgresql",
  }),
  emailAndPassword: {
    enabled: true,
    autoSignIn: false,
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
  },
  advanced: {
    ipAddress: {
      ipAddressHeaders: trustProxy ? ["x-real-ip", "x-forwarded-for"] : [],
    },
  },
  rateLimit: {
    enabled: true,
    window: 60,
    max: 10,
    customRules: {
      "/sign-in/email": {
        window: 60,
        max: 5,
      },
      "/sign-up/email": {
        window: 60,
        max: 3,
      },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== "/sign-up/email") {
        return;
      }

      if (ctx.request) {
        throw new APIError("FORBIDDEN", {
          message: "Direct registration is disabled",
        });
      }

      const userCount = await db.user.count();
      if (userCount > 0) {
        throw new APIError("FORBIDDEN", {
          message: "Registration is disabled after initial setup",
        });
      }
    }),
  },
  databaseHooks: {
    user: {
      create: {
        before: async () => {
          const userCount = await db.user.count();
          if (userCount > 0) {
            return false;
          }
        },
      },
    },
    session: {
      create: {
        after: async (session) => {
          await createAuditEvent({
            userId: session.userId,
            action: "LOGIN",
            entityType: "session",
            entityId: session.id,
          });
        },
      },
      delete: {
        after: async (session) => {
          await createAuditEvent({
            userId: session.userId,
            action: "LOGOUT",
            entityType: "session",
            entityId: session.id,
          });
        },
      },
    },
  },
  plugins: [nextCookies()],
});

export type Session = typeof auth.$Infer.Session;
