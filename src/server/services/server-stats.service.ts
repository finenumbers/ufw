import { db } from "@/lib/db";

export type ServerInventoryStats = {
  savedRuleCount: number;
  remoteRuleCount: number;
  portFindingCount: number;
};

async function loadPortFindingCounts(serverIds: string[]): Promise<Map<string, number>> {
  if (serverIds.length === 0) {
    return new Map();
  }

  const scans = await db.portScan.findMany({
    where: { serverId: { in: serverIds }, status: "SUCCESS" },
    orderBy: [{ serverId: "asc" }, { startedAt: "desc" }],
    distinct: ["serverId"],
    select: {
      serverId: true,
      summaryJson: true,
    },
  });

  return new Map(
    scans.map((scan) => {
      const summary = scan.summaryJson as { openCount?: number } | null;
      return [scan.serverId, summary?.openCount ?? 0];
    }),
  );
}


async function loadSavedRuleCounts(serverIds: string[]): Promise<Map<string, number>> {
  if (serverIds.length === 0) {
    return new Map();
  }

  const counts = await db.ruleRecord.groupBy({
    by: ["serverId"],
    where: { serverId: { in: serverIds } },
    _count: { id: true },
  });

  return new Map(counts.map((entry) => [entry.serverId, entry._count.id]));
}

async function loadRemoteRuleCounts(serverIds: string[]): Promise<Map<string, number>> {
  if (serverIds.length === 0) {
    return new Map();
  }

  const snapshots = await db.serverSnapshot.findMany({
    where: { serverId: { in: serverIds } },
    orderBy: [{ serverId: "asc" }, { capturedAt: "desc" }],
    distinct: ["serverId"],
    select: {
      serverId: true,
      _count: { select: { rules: true } },
    },
  });

  return new Map(snapshots.map((snapshot) => [snapshot.serverId, snapshot._count.rules]));
}

export function mergeServerInventoryStats(
  serverId: string,
  savedCounts: Map<string, number>,
  remoteCounts: Map<string, number>,
  portCounts: Map<string, number>,
): ServerInventoryStats {
  return {
    savedRuleCount: savedCounts.get(serverId) ?? 0,
    remoteRuleCount: remoteCounts.get(serverId) ?? 0,
    portFindingCount: portCounts.get(serverId) ?? 0,
  };
}

export async function getServerInventoryStatsMap(
  serverIds: string[],
): Promise<Map<string, ServerInventoryStats>> {
  const [savedCounts, remoteCounts, portCounts] = await Promise.all([
    loadSavedRuleCounts(serverIds),
    loadRemoteRuleCounts(serverIds),
    loadPortFindingCounts(serverIds),
  ]);

  return new Map(
    serverIds.map((serverId) => [
      serverId,
      mergeServerInventoryStats(serverId, savedCounts, remoteCounts, portCounts),
    ]),
  );
}
