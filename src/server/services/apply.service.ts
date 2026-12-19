import type { Prisma } from "@prisma/client";

import { rowsDifferFromRuleRecords } from "@/lib/rules/persisted-diff";
import { parseUnifiedRuleRows } from "@/lib/validations/rule";
import type { ApplyPreviewResult } from "@/types/apply";
import type { UfwDetectionResult } from "@/types/ufw";
import { db } from "@/lib/db";
import { runForServer } from "@/lib/queue/queue-registry";
import { diffDesiredVsRemote } from "@/lib/ufw/diff";
import { UFW_STATUS_UNREADABLE } from "@/lib/ufw/read-state";
import {
  buildApplyPlan,
  hasApplyChanges,
  rebuildApplyPlanAtConfirm,
} from "@/lib/ufw/plan";
import {
  UfwRuleValidationError,
  validateRulesForUfwApply,
  validateSshAccessPreserved,
  validateSshAccessPreservedForCores,
} from "@/lib/ufw/commands";
import {
  executeApplyPlan,
  loadUfwStatusAndRules,
  parseRefreshedUfwStatus,
  ufwDetectionFromLoad,
} from "@/lib/ufw/apply";
import { collectInterfaceOptions, loadNetworkInterfaces } from "@/lib/ssh/interfaces";
import { createChildLogger } from "@/lib/logger";
import { createAuditEvent } from "@/server/services/audit.service";
import {
  commandStep,
  semanticStep,
  startOperation,
  type OperationTracker,
} from "@/server/services/operation-progress.service";
import {
  persistSnapshotFromDetection,
  syncRuleRecordsFromDraft,
} from "@/server/services/snapshot.service";
import {
  buildPostApplyRuleRecords,
  buildPostApplyRuleRecordsFromDetection,
  resolveApplyClaimError,
  storedPlanItemsMatchPlan,
  storedSummaryMatchesPlan,
} from "@/server/services/apply-sync";
import type { UnifiedRuleRow } from "@/types/rule";
import { getLiveRemoteParsedRules } from "@/server/services/rules-view.service";
import { getServerById } from "@/server/services/server.service";
import { runSshForServer } from "@/server/services/ssh.service";
import { syncDraftOriginStates, updateDraftRules } from "@/server/services/draft.service";
import type { ApplyPlan } from "@/types/apply";

const log = createChildLogger("apply-service");
const APPLY_SESSION_RETENTION_COUNT = 20;

async function pruneOldApplySessions(serverId: string): Promise<void> {
  const stale = await db.applySession.findMany({
    where: {
      serverId,
      status: { notIn: ["PENDING", "RUNNING"] },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
    skip: APPLY_SESSION_RETENTION_COUNT,
  });

  if (stale.length === 0) {
    return;
  }

  await db.applySession.deleteMany({
    where: { id: { in: stale.map((session) => session.id) } },
  });
}

export const APPLY_REMOTE_CHANGED = "APPLY_REMOTE_CHANGED";
export const APPLY_HOST_KEY_UNVERIFIED =
  "SSH host key is not verified yet. Refresh status before applying rules.";

async function assertApplyHostKeyVerified(serverId: string) {
  const server = await getServerById(serverId);
  if (!server) {
    throw new Error("Server not found");
  }
  if (!server.sshHostKeyVerified) {
    throw new Error(APPLY_HOST_KEY_UNVERIFIED);
  }
  return server;
}

function validatePlanCommands(plan: ApplyPlan): void {
  for (const item of plan.items) {
    if (!item.remoteCommand) {
      throw new Error(
        `Cannot apply ${item.action} for rule ${item.fingerprint}: missing UFW command`,
      );
    }
  }
}

function parseDesiredRows(value: Prisma.JsonValue | null): UnifiedRuleRow[] {
  if (!value || !Array.isArray(value)) {
    return [];
  }

  return parseUnifiedRuleRows(value);
}

function summaryForTracker(
  summary: ApplyPreviewResult["plan"]["summary"],
): Record<string, number> {
  return {
    addCount: summary.addCount,
    removeCount: summary.removeCount,
    updateCount: summary.updateCount,
  };
}

async function hasDbChanges(serverId: string, desired: UnifiedRuleRow[]): Promise<boolean> {
  const records = await db.ruleRecord.findMany({
    where: { serverId },
    orderBy: { sortOrder: "asc" },
  });

  return rowsDifferFromRuleRecords(desired, records);
}

function findSessionItemForPlanItem(
  sessionItems: Array<{ id: string; fingerprint: string; sortOrder: number }>,
  planItem: ApplyPlan["items"][number],
  index: number,
) {
  return (
    sessionItems.find(
      (item) =>
        item.fingerprint === planItem.fingerprint && item.sortOrder === planItem.sortOrder,
    ) ?? sessionItems[index]
  );
}

async function buildDetectionFromClient(
  client: import("@/lib/ssh/client").SshClient,
  password?: string,
): Promise<UfwDetectionResult> {
  const loaded = await loadUfwStatusAndRules(client, password);
  const networkInterfaces = await loadNetworkInterfaces(client);
  const interfaces = collectInterfaceOptions(
    networkInterfaces,
    loaded.read === "active" ? loaded.rules : [],
  );
  return ufwDetectionFromLoad(loaded, interfaces);
}

async function buildDetectionFromRefreshedStatus(
  refreshedStatus: string | undefined,
  fallbackInterfaces: string[],
  client: import("@/lib/ssh/client").SshClient,
  password?: string,
): Promise<UfwDetectionResult> {
  if (refreshedStatus) {
    const parsed = parseRefreshedUfwStatus(refreshedStatus);
    if (parsed) {
      const interfaces = collectInterfaceOptions(
        fallbackInterfaces,
        parsed.read === "active" ? parsed.rules : [],
      );
      return ufwDetectionFromLoad(parsed, interfaces);
    }
  }

  return buildDetectionFromClient(client, password);
}

async function runDbOnlySave(
  serverId: string,
  userId: string,
  desiredRows: UnifiedRuleRow[],
  tracker: OperationTracker,
): Promise<void> {
  await tracker.markRunning();
  await tracker.setPhase("sync_db", { key: "phases.sync_db" });
  await tracker.startStep("sync_db", semanticStep("sync_db", "steps.sync_db"));

  await updateDraftRules(serverId, userId, desiredRows);

  await tracker.completeStep("sync_db");
  await tracker.setPhase("origin_states", { key: "phases.origin_states" });
  await tracker.startStep("origin_states", semanticStep("origin_states", "steps.origin_states"));
  await syncDraftOriginStates(serverId, userId);
  await tracker.completeStep("origin_states");
}

async function persistPartialApplyMetadata(
  serverId: string,
  userId: string,
  detection: UfwDetectionResult,
): Promise<void> {
  if (detection.read !== "active") return;

  await persistSnapshotFromDetection(serverId, userId, detection);
  await syncDraftOriginStates(serverId, userId);
}

export async function previewApply(
  serverId: string,
  userId: string,
  desired: UnifiedRuleRow[],
): Promise<ApplyPreviewResult> {
  const server = await assertApplyHostKeyVerified(serverId);

  const validatedDesired = parseUnifiedRuleRows(desired);
  const validationError = validateRulesForUfwApply(validatedDesired);
  if (validationError) {
    throw new Error(validationError);
  }

  const remote = await getLiveRemoteParsedRules(serverId);
  const diff = diffDesiredVsRemote(validatedDesired, remote);
  const plan = buildApplyPlan(diff, validatedDesired, remote, { sshPort: server.port });
  const dbChanges = await hasDbChanges(serverId, validatedDesired);
  const ufwChanges = hasApplyChanges(plan);

  if (!ufwChanges && !dbChanges) {
    throw new Error("No changes to apply");
  }

  if (ufwChanges) {
    const sshError = validateSshAccessPreserved(validatedDesired, server.port);
    if (sshError) {
      const remotePreservedSsh =
        validateSshAccessPreservedForCores(
          remote.map((rule) => rule.core),
          server.port,
        ) === null;
      if (remotePreservedSsh || sshError.includes("blocked by an earlier")) {
        throw new UfwRuleValidationError(sshError);
      }
    }

    validatePlanCommands(plan);
  }

  await db.applySession.updateMany({
    where: { serverId, userId, status: "PENDING" },
    data: {
      status: "CANCELLED",
      completedAt: new Date(),
      errorMessage: "Superseded by new preview",
    },
  });

  const summary = {
    ...plan.summary,
    dbSync: dbChanges,
  };

  const session = await db.applySession.create({
    data: {
      serverId,
      userId,
      status: "PENDING",
      summary,
      desiredJson: validatedDesired as unknown as Prisma.InputJsonValue,
      items: {
        create: plan.items.map((item) => ({
          action: item.action,
          fingerprint: item.fingerprint,
          beforeJson: item.before ?? undefined,
          afterJson: item.after ?? undefined,
          remoteCommand: item.remoteCommand,
          sortOrder: item.sortOrder,
          status: "PENDING",
        })),
      },
    },
  });

  await createAuditEvent({
    userId,
    action: "APPLY_PREVIEWED",
    entityType: "server",
    entityId: serverId,
    metadata: { sessionId: session.id, summary },
  });

  await pruneOldApplySessions(serverId);

  return { sessionId: session.id, plan: { items: plan.items, summary } };
}

async function runPostApplySync(
  session: { serverId: string; userId: string; desiredJson: Prisma.JsonValue | null },
  tracker: OperationTracker,
  options?: { detection?: UfwDetectionResult },
): Promise<void> {
  await tracker.setPhase("snapshot", { key: "phases.snapshot" });
  await tracker.startStep("snapshot", semanticStep("snapshot", "steps.snapshot"));
  if (options?.detection) {
    if (options.detection.read !== "active") {
      throw new Error(UFW_STATUS_UNREADABLE);
    }
    await persistSnapshotFromDetection(session.serverId, session.userId, options.detection);
  } else {
    const { captureSnapshot } = await import("@/server/services/snapshot.service");
    await captureSnapshot(session.serverId, session.userId, { skipQueue: true });
  }
  await tracker.completeStep("snapshot");

  await tracker.setPhase("sync_db", { key: "phases.sync_db" });
  await tracker.startStep("sync_db", semanticStep("sync_db", "steps.sync_db"));

  const desiredRows = parseDesiredRows(session.desiredJson);

  if (options?.detection) {
    await syncRuleRecordsFromDraft(
      session.serverId,
      buildPostApplyRuleRecordsFromDetection(options.detection, desiredRows),
    );
  } else {
    const { loadLatestSnapshot } = await import("@/server/services/snapshot.service");
    const snapshot = await loadLatestSnapshot(session.serverId);
    if (!snapshot) {
      throw new Error("Snapshot missing after apply");
    }

    await syncRuleRecordsFromDraft(
      session.serverId,
      buildPostApplyRuleRecords(snapshot.rules, desiredRows),
    );
  }
  await tracker.completeStep("sync_db");

  await tracker.setPhase("origin_states", { key: "phases.origin_states" });
  await tracker.startStep("origin_states", semanticStep("origin_states", "steps.origin_states"));
  await syncDraftOriginStates(session.serverId, session.userId);
  await tracker.completeStep("origin_states");
}

export async function confirmApply(
  sessionId: string,
  userId: string,
): Promise<{
  success: boolean;
  error?: string;
  partial?: boolean;
  needsResync?: boolean;
  needsRePreview?: boolean;
}> {
  const session = await db.applySession.findUnique({
    where: { id: sessionId },
    include: { items: { orderBy: { sortOrder: "asc" } } },
  });

  if (!session || session.userId !== userId) {
    return { success: false, error: "Apply session not found" };
  }

  try {
    await assertApplyHostKeyVerified(session.serverId);
  } catch (error) {
    const message = error instanceof Error ? error.message : APPLY_HOST_KEY_UNVERIFIED;
    return { success: false, error: message };
  }

  const claim = await db.applySession.updateMany({
    where: { id: sessionId, userId, status: "PENDING" },
    data: { status: "RUNNING", confirmedAt: new Date() },
  });

  const claimError = resolveApplyClaimError(claim.count);
  if (claimError) {
    return { success: false, error: claimError };
  }

  const desiredRows = parseDesiredRows(session.desiredJson);
  const summary = session.summary as ApplyPreviewResult["plan"]["summary"];

  await createAuditEvent({
    userId,
    action: "APPLY_CONFIRMED",
    entityType: "apply_session",
    entityId: sessionId,
  });

  if (session.items.length === 0) {
    const tracker = await startOperation({
      serverId: session.serverId,
      userId,
      type: "apply.rules",
      messageI18n: { key: "messages.apply_prepare" },
      metadata: {
        phase: "sync_db",
        phaseI18n: { key: "phases.sync_db" },
        current: 0,
        total: 2,
        summary: summaryForTracker(summary),
      },
      steps: [
        semanticStep("sync_db", "steps.sync_db"),
        semanticStep("origin_states", "steps.origin_states"),
      ],
    });

    try {
      await runForServer(session.serverId, () =>
        runDbOnlySave(session.serverId, userId, desiredRows, tracker),
      );

      await db.applySession.update({
        where: { id: sessionId },
        data: { status: "SUCCESS", completedAt: new Date() },
      });

      await createAuditEvent({
        userId,
        action: "APPLY_COMPLETED",
        entityType: "apply_session",
        entityId: sessionId,
      });

      await pruneOldApplySessions(session.serverId);
      await tracker.complete({ key: "messages.apply_complete" }, summaryForTracker(summary));
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Apply failed";
      await db.applySession.update({
        where: { id: sessionId },
        data: { status: "FAILED", errorMessage: message, completedAt: new Date() },
      });
      await tracker.fail({ key: "messages.apply_failed", params: { error: message } }, [message]);
      return { success: false, error: message };
    }
  }

  const estimatedSteps = session.items.length + 3;
  const tracker = await startOperation({
    serverId: session.serverId,
    userId,
    type: "apply.rules",
    messageI18n: { key: "messages.apply_prepare" },
    metadata: {
      phase: "ufw_commands",
      phaseI18n: { key: "phases.ufw_commands" },
      current: 0,
      total: estimatedSteps,
      summary: summaryForTracker(summary),
    },
    steps: [
      ...session.items.map((item) =>
        commandStep(item.id, item.remoteCommand ?? `${item.action} (${item.fingerprint})`),
      ),
      semanticStep("snapshot", "steps.snapshot"),
      semanticStep("sync_db", "steps.sync_db"),
      semanticStep("origin_states", "steps.origin_states"),
    ],
  });

  try {
    const sshResult = await runSshForServer(
      session.serverId,
      async (client, config) => {
        const initialDetection = await buildDetectionFromClient(client, config.password);
        if (
          (initialDetection.read !== "active" && initialDetection.read !== "inactive") ||
          (initialDetection.read === "active" &&
            initialDetection.rules.some((rule) => rule.ruleNumber == null))
        ) {
          throw new Error(UFW_STATUS_UNREADABLE);
        }
        const plan = rebuildApplyPlanAtConfirm(desiredRows, initialDetection.rules, {
          sshPort: config.port,
        });

        if (
          !storedSummaryMatchesPlan(summary, plan) ||
          !storedPlanItemsMatchPlan(session.items, plan)
        ) {
          throw new Error(APPLY_REMOTE_CHANGED);
        }

        const ufwChanges = hasApplyChanges(plan);

        if (!ufwChanges) {
          await updateDraftRules(session.serverId, userId, desiredRows);
          await syncDraftOriginStates(session.serverId, userId);
          return {
            execResult: { success: true, errors: [] as string[], partial: false },
            detection: initialDetection,
            dbOnly: true as const,
          };
        }

        validatePlanCommands(plan);

        const totalSteps = plan.items.length + 3;
        await tracker.setProgress(0, totalSteps, {
          key: "messages.apply_progress",
          params: { current: 0, total: plan.items.length, command: "prepare" },
        });

        const execResult = await executeApplyPlan(client, plan, config.password, {
          onProgress: async (event) => {
            const planItem = plan.items[event.index];
            if (!planItem) return;

            const sessionItem = findSessionItemForPlanItem(session.items, planItem, event.index);
            const command = event.item.remoteCommand ?? event.item.action;

            if (event.status === "RUNNING") {
              if (sessionItem) {
                await db.applySessionItem.update({
                  where: { id: sessionItem.id },
                  data: { status: "RUNNING" },
                });
                await tracker.startStep(
                  sessionItem.id,
                  commandStep(sessionItem.id, command),
                );
              }
              await tracker.setProgress(event.index + 1, totalSteps, {
                key: "messages.apply_progress",
                params: {
                  current: event.index + 1,
                  total: event.total,
                  command,
                },
              });
              return;
            }

            if (!sessionItem) {
              return;
            }

            if (event.status === "SUCCESS") {
              await db.applySessionItem.update({
                where: { id: sessionItem.id },
                data: { status: "SUCCESS" },
              });
              await tracker.completeStep(sessionItem.id);
              return;
            }

            await db.applySessionItem.update({
              where: { id: sessionItem.id },
              data: {
                status: "FAILED",
                errorMessage: event.error,
              },
            });
            await tracker.failStep(sessionItem.id, event.error ?? "Command failed");
          },
        });

        if (!execResult.success) {
          let detection: UfwDetectionResult | null = null;
          if (execResult.partial) {
            try {
              detection = await buildDetectionFromRefreshedStatus(
                execResult.refreshedStatus,
                initialDetection.interfaces,
                client,
                config.password,
              );
              await persistPartialApplyMetadata(session.serverId, userId, detection);
            } catch (partialSyncError) {
              log.warn(
                { err: partialSyncError, serverId: session.serverId, sessionId },
                "Failed to persist partial apply snapshot after UFW error",
              );
            }
          }
          return { execResult, detection, dbOnly: false as const };
        }

        let detection: UfwDetectionResult | null = null;
        try {
          detection = await buildDetectionFromRefreshedStatus(
            execResult.refreshedStatus,
            initialDetection.interfaces,
            client,
            config.password,
          );
          await updateDraftRules(session.serverId, userId, desiredRows);
          await runPostApplySync(session, tracker, { detection });
          return { execResult, detection, dbOnly: false as const };
        } catch (syncError) {
          const message =
            syncError instanceof Error ? syncError.message : "Post-apply sync failed";
          if (detection) {
            try {
              await persistPartialApplyMetadata(session.serverId, userId, detection);
            } catch (partialSyncError) {
              log.warn(
                { err: partialSyncError, serverId: session.serverId, sessionId },
                "Failed to persist partial snapshot after post-apply sync failure",
              );
            }
          }
          return {
            execResult,
            detection,
            dbOnly: false as const,
            syncFailed: true as const,
            syncError: message,
          };
        }
      },
      { onStart: async () => tracker.markRunning() },
    );

    if (sshResult.dbOnly) {
      await db.applySession.update({
        where: { id: sessionId },
        data: { status: "SUCCESS", completedAt: new Date() },
      });

      await createAuditEvent({
        userId,
        action: "APPLY_COMPLETED",
        entityType: "apply_session",
        entityId: sessionId,
      });

      await pruneOldApplySessions(session.serverId);
      await tracker.complete({ key: "messages.apply_complete" }, summaryForTracker(summary));
      return { success: true };
    }

    if (!sshResult.execResult.success) {
      const sessionStatus = sshResult.execResult.partial ? "PARTIAL" : "FAILED";

      await db.applySession.update({
        where: { id: sessionId },
        data: {
          status: sessionStatus,
          errorMessage: sshResult.execResult.errors.join("; "),
          completedAt: new Date(),
        },
      });

      await createAuditEvent({
        userId,
        action: "APPLY_FAILED",
        entityType: "apply_session",
        entityId: sessionId,
        metadata: {
          errors: sshResult.execResult.errors,
          partial: sshResult.execResult.partial ?? false,
        },
      });

      await tracker.fail(
        {
          key: "messages.apply_failed",
          params: { error: sshResult.execResult.errors[0] ?? "unknown error" },
        },
        sshResult.execResult.errors,
      );

      return {
        success: false,
        error: sshResult.execResult.errors.join("; "),
        partial: sshResult.execResult.partial,
        needsResync: Boolean(sshResult.execResult.partial),
      };
    }

    if ("syncFailed" in sshResult && sshResult.syncFailed) {
      const message = sshResult.syncError ?? "Post-apply sync failed";

      await db.applySession.update({
        where: { id: sessionId },
        data: {
          status: "PARTIAL",
          errorMessage: message,
          completedAt: new Date(),
        },
      });

      await createAuditEvent({
        userId,
        action: "APPLY_FAILED",
        entityType: "apply_session",
        entityId: sessionId,
        metadata: { errors: [message], partial: true, syncFailed: true },
      });

      await tracker.fail(
        { key: "messages.apply_failed", params: { error: message } },
        [message],
      );

      return {
        success: false,
        error: message,
        partial: true,
        needsResync: true,
      };
    }

    if (!sshResult.detection) {
      throw new Error("Post-apply snapshot data missing");
    }

    await db.applySession.update({
      where: { id: sessionId },
      data: { status: "SUCCESS", completedAt: new Date() },
    });

    await createAuditEvent({
      userId,
      action: "APPLY_COMPLETED",
      entityType: "apply_session",
      entityId: sessionId,
    });

    await pruneOldApplySessions(session.serverId);
    await tracker.complete({ key: "messages.apply_complete" }, summaryForTracker(summary));

    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Apply failed";

    if (message === UFW_STATUS_UNREADABLE) {
      await db.applySession.update({
        where: { id: sessionId },
        data: {
          status: "CANCELLED",
          completedAt: new Date(),
          errorMessage: "UFW status could not be read",
        },
      });
      await tracker.fail(
        { key: "messages.apply_failed", params: { error: message } },
        [message],
      );
      return { success: false, error: UFW_STATUS_UNREADABLE };
    }

    if (message === APPLY_REMOTE_CHANGED) {
      await db.applySession.update({
        where: { id: sessionId },
        data: {
          status: "PENDING",
          confirmedAt: null,
          errorMessage: "Remote UFW state changed since preview",
        },
      });
      await tracker.fail(
        { key: "messages.apply_failed", params: { error: message } },
        [message],
      );
      return { success: false, error: APPLY_REMOTE_CHANGED, needsRePreview: true };
    }

    await db.applySession.update({
      where: { id: sessionId },
      data: { status: "FAILED", errorMessage: message, completedAt: new Date() },
    });
    await tracker.fail({ key: "messages.apply_failed", params: { error: message } }, [message]);
    return { success: false, error: message };
  }
}

export async function getApplySession(sessionId: string) {
  return db.applySession.findUnique({
    where: { id: sessionId },
    include: { items: { orderBy: { sortOrder: "asc" } } },
  });
}
