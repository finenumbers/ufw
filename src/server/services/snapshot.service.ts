import { cache } from "react";
import type { Prisma } from "@prisma/client";

import { db } from "@/lib/db";
import { runForServer } from "@/lib/queue/queue-registry";
import { computeFingerprint } from "@/lib/ufw/fingerprint";
import { readUfwStatusLine } from "@/lib/ufw/parser";
import { snapshotBlockedReason } from "@/lib/ufw/read-state";
import type { RuleCore } from "@/types/rule";
import type { ParsedRemoteRule, UfwDetectionResult, UfwReadState } from "@/types/ufw";
import { createAuditEvent } from "@/server/services/audit.service";
import { detectUfwStateWithoutQueue } from "@/server/services/ssh.service";

function mapCoreFields(core: RuleCore) {
  return {
    action: core.action,
    direction: core.direction ?? null,
    interface: core.interface ?? null,
    protocol: core.protocol ?? null,
    fromAddress: core.fromAddress ?? null,
    fromPort: core.fromPort ?? null,
    toAddress: core.toAddress ?? null,
    toPort: core.toPort ?? null,
    appName: core.appName ?? null,
    logMode: core.logMode,
    ruleComment: core.ruleComment ?? null,
    ipv6: core.ipv6,
  };
}

function dedupeDetectionRules(rules: ParsedRemoteRule[]): ParsedRemoteRule[] {
  const seenFingerprints = new Set<string>();
  return rules.filter((rule) => {
    if (seenFingerprints.has(rule.fingerprint)) {
      return false;
    }
    seenFingerprints.add(rule.fingerprint);
    return true;
  });
}

const SNAPSHOT_RETENTION_COUNT = 10;

async function pruneOldSnapshots(serverId: string): Promise<void> {
  const staleSnapshots = await db.serverSnapshot.findMany({
    where: { serverId },
    orderBy: { capturedAt: "desc" },
    select: { id: true },
    skip: SNAPSHOT_RETENTION_COUNT,
  });

  if (staleSnapshots.length === 0) {
    return;
  }

  await db.serverSnapshot.deleteMany({
    where: { id: { in: staleSnapshots.map((snapshot) => snapshot.id) } },
  });
}

function readFromSnapshot(snapshot: {
  ufwInstalled: boolean;
  ufwActive: boolean;
  rawStatus: string | null;
}): UfwReadState {
  const line = readUfwStatusLine(snapshot.rawStatus ?? "");
  if (line === "active" || line === "inactive") return line;
  if (snapshot.ufwInstalled && snapshot.ufwActive) return "active";
  if (snapshot.ufwInstalled) return "inactive";
  return "missing";
}

export async function persistSnapshotFromDetection(
  serverId: string,
  userId: string,
  detection: UfwDetectionResult,
): Promise<{ snapshotId: string; rulesCount: number }> {
  const blocked = snapshotBlockedReason(detection.read);
  if (blocked) {
    throw new Error(blocked);
  }

  const uniqueRules = dedupeDetectionRules(detection.rules);

  const snapshot = await db.serverSnapshot.create({
    data: {
      serverId,
      ufwInstalled: detection.installed,
      ufwActive: detection.active,
      rawStatus: detection.status.rawStatus,
      interfaceOptions: detection.interfaces,
      rules: {
        create: uniqueRules.map((rule, index) => ({
          fingerprint: rule.fingerprint,
          sortOrder: index,
          ...mapCoreFields(rule.core),
          rawLine: rule.rawLine,
        })),
      },
    },
  });

  await createAuditEvent({
    userId,
    action: "SNAPSHOT_LOADED",
    entityType: "server",
    entityId: serverId,
    metadata: { snapshotId: snapshot.id, rulesCount: detection.rules.length },
  });

  await pruneOldSnapshots(serverId);

  return { snapshotId: snapshot.id, rulesCount: detection.rules.length };
}

export type CaptureSnapshotOptions = import("@/lib/queue/queue-registry").RunForServerOptions & {
  skipQueue?: boolean;
};

export async function captureSnapshot(
  serverId: string,
  userId: string,
  options?: CaptureSnapshotOptions,
): Promise<{ snapshotId: string; rulesCount: number }> {
  const { skipQueue, ...queueOptions } = options ?? {};
  const work = async () => {
    const detection = await detectUfwStateWithoutQueue(serverId);
    return persistSnapshotFromDetection(serverId, userId, detection);
  };
  return skipQueue ? work() : runForServer(serverId, work, queueOptions);
}

const snapshotInclude = {
  rules: { orderBy: { sortOrder: "asc" as const } },
};

export async function loadLatestSnapshot(serverId: string) {
  return db.serverSnapshot.findFirst({
    where: { serverId },
    orderBy: { capturedAt: "desc" },
    include: snapshotInclude,
  });
}

export const getLatestSnapshot = cache(async (serverId: string) => {
  return loadLatestSnapshot(serverId);
});

export function detectionFromSnapshot(
  snapshot: NonNullable<Awaited<ReturnType<typeof getLatestSnapshot>>>,
): UfwDetectionResult {
  return {
    installed: snapshot.ufwInstalled,
    active: snapshot.ufwActive,
    read: readFromSnapshot(snapshot),
    status: {
      installed: snapshot.ufwInstalled,
      active: snapshot.ufwActive,
      rawStatus: snapshot.rawStatus ?? "",
    },
    rules: snapshot.rules.map((rule) => ({
      fingerprint: rule.fingerprint,
      rawLine: rule.rawLine ?? "",
      core: {
        action: rule.action,
        direction: rule.direction,
        interface: rule.interface,
        protocol: rule.protocol,
        fromAddress: rule.fromAddress,
        fromPort: rule.fromPort,
        toAddress: rule.toAddress,
        toPort: rule.toPort,
        appName: rule.appName,
        logMode: rule.logMode,
        ruleComment: rule.ruleComment,
        ipv6: rule.ipv6,
      },
    })),
    interfaces: snapshot.interfaceOptions,
  };
}

export async function getSnapshotInterfaceOptions(serverId: string): Promise<string[]> {
  const snapshot = await loadLatestSnapshot(serverId);
  return snapshot?.interfaceOptions ?? [];
}

export async function persistSnapshotInterfaceOptions(
  serverId: string,
  interfaceOptions: string[],
  snapshot?: Awaited<ReturnType<typeof loadLatestSnapshot>>,
): Promise<void> {
  const target = snapshot ?? (await loadLatestSnapshot(serverId));
  if (!target) return;

  await db.serverSnapshot.update({
    where: { id: target.id },
    data: { interfaceOptions },
  });
}

export async function syncRuleRecordsFromDraft(
  serverId: string,
  rows: Array<{
    fingerprint: string;
    sortOrder: number;
    core: RuleCore;
    ui: { group?: string | null; name?: string | null; notes?: string | null };
  }>,
  tx?: Prisma.TransactionClient,
) {
  const seenFingerprints = new Set<string>();
  const uniqueRows: Array<{
    serverId: string;
    fingerprint: string;
    sortOrder: number;
    action: RuleCore["action"];
    direction: RuleCore["direction"] | null;
    interface: string | null;
    protocol: RuleCore["protocol"] | null;
    fromAddress: string | null;
    fromPort: string | null;
    toAddress: string | null;
    toPort: string | null;
    appName: string | null;
    logMode: RuleCore["logMode"];
    ruleComment: string | null;
    ipv6: boolean;
    group: string | null;
    name: string | null;
    notes: string | null;
  }> = [];

  for (const row of rows) {
    const fingerprint = row.fingerprint || computeFingerprint(row.core);
    if (seenFingerprints.has(fingerprint)) {
      continue;
    }
    seenFingerprints.add(fingerprint);
    uniqueRows.push({
      serverId,
      fingerprint,
      sortOrder: row.sortOrder,
      ...mapCoreFields(row.core),
      group: row.ui.group ?? null,
      name: row.ui.name ?? null,
      notes: row.ui.notes ?? null,
    });
  }

  const runSync = async (client: Prisma.TransactionClient) => {
    await client.ruleRecord.deleteMany({ where: { serverId } });
    if (uniqueRows.length > 0) {
      await client.ruleRecord.createMany({ data: uniqueRows });
    }
  };

  if (tx) {
    await runSync(tx);
    return;
  }

  await db.$transaction(async (client) => {
    await runSync(client);
  });
}
