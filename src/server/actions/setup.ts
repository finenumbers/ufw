"use server";

import { Prisma } from "@prisma/client";
import { APIError } from "better-auth/api";
import { headers } from "next/headers";

import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { createChildLogger } from "@/lib/logger";
import { assertRateLimit, getClientIp } from "@/lib/rate-limit";
import { setupSchema, type SetupInput } from "@/lib/validations/auth";
import { createAuditEvent } from "@/server/services/audit.service";
import {
  assertSetupAvailable,
  SetupAlreadyCompletedError,
} from "@/server/services/setup.service";

const log = createChildLogger("setup");

function isUniqueConstraintError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    return true;
  }
  if (error instanceof Error && "cause" in error && error.cause) {
    return isUniqueConstraintError(error.cause);
  }
  return false;
}

export async function completeSetupAction(
  input: SetupInput,
): Promise<{ success: true } | { success: false; error: string }> {
  const requestHeaders = await headers();
  const ip = getClientIp(requestHeaders);
  const rateLimit = assertRateLimit(`setup:${ip}`, { limit: 5, windowMs: 60_000 });
  if (!rateLimit.allowed) {
    return { success: false, error: "Too many setup attempts. Please try again later." };
  }

  const parsed = setupSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
  }

  try {
    await assertSetupAvailable();

    const result = await auth.api.signUpEmail({
      body: {
        email: parsed.data.email,
        password: parsed.data.password,
        name: parsed.data.name,
      },
    });

    await createAuditEvent({
      userId: result.user?.id ?? null,
      action: "SETUP_COMPLETED",
      metadata: { email: parsed.data.email },
    });

    return { success: true };
  } catch (error) {
    if (
      error instanceof SetupAlreadyCompletedError ||
      isUniqueConstraintError(error) ||
      (error instanceof APIError && error.status === "FORBIDDEN")
    ) {
      return { success: false, error: "Setup already completed" };
    }

    const alreadySetup = await db.user
      .count()
      .then((count) => count > 0)
      .catch(() => false);
    if (alreadySetup) {
      return { success: false, error: "Setup already completed" };
    }

    log.error({ err: error }, "Initial setup failed");
    return { success: false, error: "Setup failed. Please try again." };
  }
}
