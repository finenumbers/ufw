"use server";

import { revalidatePath } from "next/cache";

import { sanitizeApplyClientError, sanitizeGenericClientError } from "@/lib/errors/sanitize";
import { requireUserIdForAction } from "@/lib/auth/require-user";
import { assertRateLimit } from "@/lib/rate-limit";
import { UFW_STATUS_UNREADABLE } from "@/lib/ufw/read-state";
import { getServerPath } from "@/lib/server-path";
import type { ApplyPreviewResult } from "@/types/apply";
import { previewApply, confirmApply, getApplySession } from "@/server/services/apply.service";
import { getServerById } from "@/server/services/server.service";

export async function previewApplyAction(
  serverId: string,
  desired: import("@/types/rule").UnifiedRuleRow[],
): Promise<{ success: true; data: ApplyPreviewResult } | { success: false; error: string }> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return auth.failure;
  }

  try {
    const rateLimit = assertRateLimit(`apply-preview:${auth.userId}:${serverId}`, {
      limit: 10,
      windowMs: 60_000,
    });
    if (!rateLimit.allowed) {
      return {
        success: false,
        error: "Too many apply preview attempts. Please try again later.",
      };
    }

    const data = await previewApply(serverId, auth.userId, desired);
    return { success: true, data };
  } catch (error) {
    return {
      success: false,
      error: sanitizeGenericClientError(error, "Preview failed"),
    };
  }
}

export async function confirmApplyAction(
  sessionId: string,
): Promise<{
  success: boolean;
  error?: string;
  partial?: boolean;
  needsResync?: boolean;
  needsRePreview?: boolean;
}> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return auth.failure;
  }

  const rateLimit = assertRateLimit(`apply:${auth.userId}`, { limit: 5, windowMs: 60_000 });
  if (!rateLimit.allowed) {
    return { success: false, error: "Too many apply attempts. Please try again later." };
  }

  const result = await confirmApply(sessionId, auth.userId);

  const session = await getApplySession(sessionId);
  const server = session ? await getServerById(session.serverId) : null;

  if (result.success || result.needsResync || result.partial) {
    if (server) {
      revalidatePath(getServerPath(server.host));
    }
    revalidatePath("/servers");
    revalidatePath("/operations");
  }

  if (result.success) {
    return result;
  }

  if (!result.success && result.error && !result.needsRePreview) {
    if (result.error === UFW_STATUS_UNREADABLE) {
      return {
        ...result,
        error: "UFW status could not be read. Refresh server status and try again.",
      };
    }

    return {
      ...result,
      error: sanitizeApplyClientError([result.error]),
    };
  }

  return result;
}
