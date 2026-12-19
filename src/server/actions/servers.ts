"use server";

import { revalidatePath } from "next/cache";
import { getTranslations } from "next-intl/server";

import { verifyUserPassword } from "@/lib/auth/password-verify";
import { requireUserId, requireUserIdForAction } from "@/lib/auth/require-user";
import { createExportToken } from "@/lib/export-token";
import {
  sanitizeConfigImportError,
  sanitizeRemoteOperationError,
} from "@/lib/errors/sanitize";
import { assertImportFileSize } from "@/lib/imports/import-limits";
import {
  checkOperationRateLimit,
  createRateLimitedFailure,
} from "@/lib/operation-rate-limit";
import { runForServer } from "@/lib/queue/queue-registry";
import { assertRateLimit } from "@/lib/rate-limit";
import { decodeServerAddress, getServerPath } from "@/lib/server-path";
import type { ActionFailureResult } from "@/types/action-result";
import { readSshTargetPolicy } from "@/lib/ssh/target-policy";
import { createServerSchema, type ServerInput } from "@/lib/validations/server";
import {
  applyServersConfigImport,
  diffServersConfigImport,
} from "@/server/services/server-config.service";
import {
  createServer,
  deleteServer,
  getServerByHost,
  getServerById,
  listServersWithInventoryStats,
  SERVER_DUPLICATE_ERROR,
  updateServer,
} from "@/server/services/server.service";
import {
  detectUfwStateWithoutQueue,
  remoteEnableUfwWithoutQueue,
  remoteInstallUfwWithoutQueue,
} from "@/server/services/ssh.service";
import {
  refreshRemoteRules,
  refreshRemoteRulesUnlocked,
} from "@/server/services/rules-view.service";
import { createAuditEvent } from "@/server/services/audit.service";
import {
  semanticStep,
  startOperation,
} from "@/server/services/operation-progress.service";

async function revalidateServerPaths(serverId: string) {
  const server = await getServerById(serverId);
  if (!server) return;

  revalidatePath(getServerPath(server.host));
  revalidatePath(getServerPath(server.host, "/edit"));
}

export async function getServersAction() {
  await requireUserId();
  return listServersWithInventoryStats();
}

export async function getServerByAddressAction(serverAddress: string) {
  await requireUserId();
  const host = decodeServerAddress(serverAddress);
  return getServerByHost(host);
}

async function mapServerSaveError(
  error: string,
  input: ServerInput,
): Promise<string> {
  if (error !== SERVER_DUPLICATE_ERROR) {
    return error;
  }

  const t = await getTranslations("serverForm");
  return t("duplicateServer", { host: input.host, port: input.port });
}

export async function createServerAction(
  input: ServerInput,
): Promise<{ success: true; serverAddress: string } | { success: false; error: string }> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return auth.failure;
  }

  const parsed = createServerSchema(readSshTargetPolicy()).safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
  }

  const result = await createServer(parsed.data, auth.userId);
  if (!result.success) {
    return {
      success: false,
      error: await mapServerSaveError(result.error, parsed.data),
    };
  }

  revalidatePath("/servers");
  return { success: true, serverAddress: result.server.host };
}

export async function updateServerAction(
  id: string,
  input: ServerInput,
): Promise<{ success: true; serverAddress: string } | { success: false; error: string }> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return auth.failure;
  }

  const parsed = createServerSchema(readSshTargetPolicy()).safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
  }

  const existing = await getServerById(id);
  const result = await updateServer(id, parsed.data, auth.userId);
  if (!result.success) {
    return {
      success: false,
      error: await mapServerSaveError(result.error, parsed.data),
    };
  }

  if (existing) {
    revalidatePath(getServerPath(existing.host));
    revalidatePath(getServerPath(existing.host, "/edit"));
  }

  revalidatePath("/servers");
  revalidatePath(getServerPath(result.server.host));
  revalidatePath(getServerPath(result.server.host, "/edit"));

  return { success: true, serverAddress: result.server.host };
}

export async function deleteServerAction(
  id: string,
): Promise<{ success: true } | { success: false; error: string }> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return auth.failure;
  }

  const existing = await getServerById(id);
  if (!existing) {
    return { success: false, error: "Server not found" };
  }

  const result = await deleteServer(id, auth.userId);
  if (!result.success) {
    return result;
  }

  revalidatePath("/servers");
  revalidatePath(getServerPath(existing.host));
  revalidatePath(getServerPath(existing.host, "/edit"));
  revalidatePath("/operations");

  return { success: true };
}

export async function syncRemoteRulesAction(
  serverId: string,
): Promise<{ success: true } | ActionFailureResult> {
  return runRemoteRulesSync(serverId);
}

async function runRemoteRulesSync(
  serverId: string,
): Promise<{ success: true } | ActionFailureResult> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return auth.failure;
  }

  const rateLimit = checkOperationRateLimit(`ufw-refresh:${serverId}`);
  if (!rateLimit.allowed) {
    return createRateLimitedFailure(rateLimit.retryAfterMs);
  }

  const tracker = await startOperation({
    serverId,
    userId: auth.userId,
    type: "ufw.sync",
    messageI18n: { key: "messages.sync_start" },
    steps: [
      semanticStep("load_ufw", "steps.load_ufw"),
      semanticStep("draft_sync", "steps.draft_sync"),
    ],
  });

  try {
    await refreshRemoteRules(serverId, auth.userId, tracker);
    await revalidateServerPaths(serverId);
    await tracker.complete({ key: "messages.sync_complete" });
    return { success: true };
  } catch (error) {
    const message = sanitizeRemoteOperationError(error, "Sync failed");
    await tracker.fail({ key: "messages.operation_failed", params: { error: message } }, [message]);
    return { success: false, error: message };
  }
}

export async function loadUfwStateAction(
  serverId: string,
): Promise<
  | { success: true; state: Awaited<ReturnType<typeof detectUfwStateWithoutQueue>> }
  | ActionFailureResult
> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return auth.failure;
  }

  const rateLimit = checkOperationRateLimit(`ufw-refresh:${serverId}`);
  if (!rateLimit.allowed) {
    return createRateLimitedFailure(rateLimit.retryAfterMs);
  }

  const tracker = await startOperation({
    serverId,
    userId: auth.userId,
    type: "ufw.refresh",
    messageI18n: { key: "messages.refresh_start" },
    steps: [semanticStep("detect", "steps.detect")],
  });

  try {
    const state = await runForServer(
      serverId,
      async () => {
        const detected = await detectUfwStateWithoutQueue(serverId);
        await tracker.completeStep("detect");

        if (detected.read === "active") {
          await tracker.addStep(semanticStep("load_ufw", "steps.load_ufw"));
          await tracker.addStep(semanticStep("draft_sync", "steps.draft_sync"));
          await refreshRemoteRulesUnlocked(serverId, auth.userId, tracker, detected);
        }

        return detected;
      },
      {
        onStart: async () => {
          await tracker.markRunning();
          await tracker.startStep("detect", semanticStep("detect", "steps.detect"));
        },
      },
    );

    await revalidateServerPaths(serverId);
    await tracker.complete({ key: "messages.refresh_complete" });
    return { success: true, state };
  } catch (error) {
    const message = sanitizeRemoteOperationError(error, "Refresh failed");
    await tracker.fail({ key: "messages.operation_failed", params: { error: message } }, [message]);
    return { success: false, error: message };
  }
}

export async function installUfwAction(
  serverId: string,
): Promise<{ success: boolean; message: string }> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return { success: false, message: auth.failure.error };
  }

  const rateLimit = assertRateLimit(`ufw-install:${serverId}`, { limit: 3, windowMs: 60_000 });
  if (!rateLimit.allowed) {
    return {
      success: false,
      message: "Too many install attempts. Please try again later.",
    };
  }

  const tracker = await startOperation({
    serverId,
    userId: auth.userId,
    type: "ufw.install",
    messageI18n: { key: "messages.install_start" },
    steps: [
      semanticStep("install", "steps.install"),
      semanticStep("enable", "steps.enable"),
      semanticStep("load_ufw", "steps.load_ufw"),
      semanticStep("draft_sync", "steps.draft_sync"),
    ],
  });

  try {
    const outcome = await runForServer(
      serverId,
      async () => {
        const installResult = await remoteInstallUfwWithoutQueue(serverId);

        await createAuditEvent({
          userId: auth.userId,
          action: "UFW_INSTALL",
          entityType: "server",
          entityId: serverId,
          metadata: { success: installResult.success },
        });

        if (!installResult.success) {
          await tracker.failStep("install", installResult.message);
          await tracker.fail(
            { key: "messages.operation_failed", params: { error: installResult.message } },
            [installResult.message],
          );
          return installResult;
        }

        await tracker.completeStep("install");
        await tracker.startStep("enable", semanticStep("enable", "steps.enable"));

        const enableResult = await remoteEnableUfwWithoutQueue(serverId);

        await createAuditEvent({
          userId: auth.userId,
          action: "UFW_ENABLE",
          entityType: "server",
          entityId: serverId,
          metadata: { success: enableResult.success },
        });

        if (!enableResult.success) {
          await tracker.failStep("enable", enableResult.message);
          await tracker.fail(
            { key: "messages.operation_failed", params: { error: enableResult.message } },
            [enableResult.message],
          );
          return enableResult;
        }

        await tracker.completeStep("enable");

        const state = await detectUfwStateWithoutQueue(serverId);
        if (state.read !== "active") {
          const message = "UFW is not active after install and enable";
          await tracker.fail(
            { key: "messages.operation_failed", params: { error: message } },
            [message],
          );
          return { success: false, message };
        }

        await refreshRemoteRulesUnlocked(serverId, auth.userId, tracker, state);
        await tracker.complete({ key: "messages.install_complete" });
        return { success: true, message: "UFW installed and enabled successfully" };
      },
      {
        onStart: async () => {
          await tracker.markRunning();
          await tracker.startStep("install", semanticStep("install", "steps.install"));
        },
      },
    );

    await revalidateServerPaths(serverId);
    return outcome;
  } catch (error) {
    const message = sanitizeRemoteOperationError(error, "Install failed");
    await tracker.fail({ key: "messages.operation_failed", params: { error: message } }, [message]);
    return { success: false, message };
  }
}

export async function enableUfwAction(
  serverId: string,
): Promise<{ success: boolean; message: string }> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return { success: false, message: auth.failure.error };
  }

  const rateLimit = assertRateLimit(`ufw-enable:${serverId}`, { limit: 3, windowMs: 60_000 });
  if (!rateLimit.allowed) {
    return {
      success: false,
      message: "Too many enable attempts. Please try again later.",
    };
  }

  const tracker = await startOperation({
    serverId,
    userId: auth.userId,
    type: "ufw.enable",
    messageI18n: { key: "messages.enable_start" },
    steps: [
      semanticStep("enable", "steps.enable"),
      semanticStep("load_ufw", "steps.load_ufw"),
      semanticStep("draft_sync", "steps.draft_sync"),
    ],
  });

  try {
    const outcome = await runForServer(
      serverId,
      async () => {
        const enableResult = await remoteEnableUfwWithoutQueue(serverId);

        await createAuditEvent({
          userId: auth.userId,
          action: "UFW_ENABLE",
          entityType: "server",
          entityId: serverId,
          metadata: { success: enableResult.success },
        });

        if (!enableResult.success) {
          await tracker.failStep("enable", enableResult.message);
          await tracker.fail(
            { key: "messages.operation_failed", params: { error: enableResult.message } },
            [enableResult.message],
          );
          return enableResult;
        }

        await tracker.completeStep("enable");

        const state = await detectUfwStateWithoutQueue(serverId);
        if (state.read !== "active") {
          const message = "UFW is not active after enable";
          await tracker.fail(
            { key: "messages.operation_failed", params: { error: message } },
            [message],
          );
          return { success: false, message };
        }

        await refreshRemoteRulesUnlocked(serverId, auth.userId, tracker, state);
        await tracker.complete({ key: "messages.enable_complete" });
        return { success: true, message: "UFW enabled successfully" };
      },
      {
        onStart: async () => {
          await tracker.markRunning();
          await tracker.startStep("enable", semanticStep("enable", "steps.enable"));
        },
      },
    );

    await revalidateServerPaths(serverId);
    return outcome;
  } catch (error) {
    const message = sanitizeRemoteOperationError(error, "Enable failed");
    await tracker.fail({ key: "messages.operation_failed", params: { error: message } }, [message]);
    return { success: false, message };
  }
}

async function readConfigFile(formData: FormData): Promise<string> {
  const file = formData.get("file");

  if (!(file instanceof File)) {
    throw new Error("No file provided");
  }

  assertImportFileSize(file.size);
  return file.text();
}

export async function previewImportServersConfigAction(
  formData: FormData,
): Promise<
  | {
      success: true;
      diff: Awaited<ReturnType<typeof diffServersConfigImport>>;
    }
  | { success: false; error: string }
> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return auth.failure;
  }

  const rateLimit = assertRateLimit(`servers-config-import-preview:${auth.userId}`, {
    limit: 10,
    windowMs: 60_000,
  });

  if (!rateLimit.allowed) {
    return { success: false, error: "Too many import preview attempts. Please try again later." };
  }

  try {
    const content = await readConfigFile(formData);
    const diff = await diffServersConfigImport(content);
    return { success: true, diff };
  } catch (error) {
    return { success: false, error: sanitizeConfigImportError(error) };
  }
}

export async function confirmConfigExportAction(
  password: string,
): Promise<{ success: true; token: string } | { success: false; error: string }> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return auth.failure;
  }

  const rateLimit = assertRateLimit(`config-export:${auth.userId}`, {
    limit: 5,
    windowMs: 60_000,
  });

  if (!rateLimit.allowed) {
    return { success: false, error: "Too many export attempts. Please try again later." };
  }

  const valid = await verifyUserPassword(auth.userId, password);
  if (!valid) {
    return { success: false, error: "Invalid password" };
  }

  return { success: true, token: createExportToken(auth.userId) };
}

export async function importServersConfigAction(
  formData: FormData,
  password: string,
): Promise<
  | { success: true; diff: Awaited<ReturnType<typeof diffServersConfigImport>> }
  | { success: false; error: string }
> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return auth.failure;
  }

  const rateLimit = assertRateLimit(`servers-config-import:${auth.userId}`, {
    limit: 10,
    windowMs: 60_000,
  });

  if (!rateLimit.allowed) {
    return { success: false, error: "Too many import attempts. Please try later." };
  }

  const valid = await verifyUserPassword(auth.userId, password);
  if (!valid) {
    return { success: false, error: "Invalid password" };
  }

  try {
    const content = await readConfigFile(formData);
    const { diff } = await applyServersConfigImport(content, auth.userId);

    revalidatePath("/servers");
    for (const entry of diff.toDelete) {
      revalidatePath(getServerPath(entry.host));
      revalidatePath(getServerPath(entry.host, "/edit"));
    }

    return { success: true, diff };
  } catch (error) {
    return { success: false, error: sanitizeConfigImportError(error) };
  }
}
