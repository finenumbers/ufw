import {
  buildUfwAddCommand,
  buildUfwDeleteCommand,
  buildUfwInsertCommand,
  resolveIpVersionForUfwCommand,
  ruleAllowsInboundSsh,
} from "@/lib/ufw/commands";
import {
  diffDesiredVsRemote,
  getDesiredOrderedRules,
  needsOrderResync,
  resolveRuleFingerprint,
  type DiffResult,
} from "@/lib/ufw/diff";
import { UFW_STATUS_UNREADABLE } from "@/lib/ufw/read-state";
import type { ApplyPlan, ApplyPlanItem } from "@/types/apply";
import type { RuleCore, RuleUiMetadata, UnifiedRuleRow } from "@/types/rule";
import type { ParsedRemoteRule } from "@/types/ufw";

export type BuildApplyPlanOptions = {
  sshPort?: number;
};

type LiveEntry = {
  fingerprint: string;
  core: RuleCore;
  ipv6: boolean;
  isSsh: boolean;
  isDuplicate: boolean;
  isPermanentRemoval: boolean;
  deferredRemoval: boolean;
};

function toPlanAfter(row: UnifiedRuleRow): {
  core: UnifiedRuleRow["core"];
  ui: RuleUiMetadata;
} {
  return {
    core: row.core,
    ui: {
      group: row.ui.group,
      name: row.ui.name,
      notes: row.ui.notes,
    },
  };
}

/**
 * Maximum-weight strictly increasing subsequence over desired indices.
 * Heavily weights SSH-preserving rules so they remain anchored in place instead of
 * being deleted and re-inserted during a reorder.
 */
function selectAnchoredFingerprints(
  entries: Array<{ fingerprint: string; desiredIndex: number; weight: number }>,
): Set<string> {
  const n = entries.length;
  if (n === 0) return new Set();

  const dp = new Array<number>(n).fill(0);
  const prev = new Array<number>(n).fill(-1);

  let bestEnd = 0;
  for (let i = 0; i < n; i += 1) {
    dp[i] = entries[i].weight;
    for (let j = 0; j < i; j += 1) {
      if (entries[j].desiredIndex < entries[i].desiredIndex) {
        const candidate = dp[j] + entries[i].weight;
        if (candidate > dp[i]) {
          dp[i] = candidate;
          prev[i] = j;
        }
      }
    }
    if (dp[i] > dp[bestEnd]) {
      bestEnd = i;
    }
  }

  const anchored = new Set<string>();
  for (let idx = bestEnd; idx !== -1; idx = prev[idx]) {
    anchored.add(entries[idx].fingerprint);
  }
  return anchored;
}

export function buildApplyPlan(
  diff: DiffResult,
  desired: UnifiedRuleRow[],
  remote: ParsedRemoteRule[],
  options?: BuildApplyPlanOptions,
): ApplyPlan {
  const sshPort = options?.sshPort ?? 22;
  const desiredOrdered = getDesiredOrderedRules(desired);
  const desiredIndexByFp = new Map(
    desiredOrdered.map((row, index) => [resolveRuleFingerprint(row), index]),
  );
  const orderResync = needsOrderResync(desired, remote);
  const permanentRemoveCount = diff.items.filter((item) => item.action === "REMOVE").length;
  const hasMutations = diff.items.length > 0 || orderResync;

  if (hasMutations && remote.some((rule) => rule.ruleNumber == null)) {
    throw new Error(UFW_STATUS_UNREADABLE);
  }

  if (!hasMutations) {
    return {
      items: [],
      summary: {
        addCount: 0,
        removeCount: 0,
        updateCount: 0,
        orderResync: false,
      },
    };
  }

  const sortedRemote = [...remote].sort((a, b) => (a.ruleNumber ?? 0) - (b.ruleNumber ?? 0));
  const remoteMatchedSet = new Set<string>();
  const seenRemoteFp = new Set<string>();

  const live: LiveEntry[] = sortedRemote.map((rule) => {
    const inDesired = desiredIndexByFp.has(rule.fingerprint);
    const isDuplicate = inDesired && seenRemoteFp.has(rule.fingerprint);
    seenRemoteFp.add(rule.fingerprint);
    if (inDesired && !isDuplicate) {
      remoteMatchedSet.add(rule.fingerprint);
    }

    return {
      fingerprint: rule.fingerprint,
      core: rule.core,
      ipv6: resolveIpVersionForUfwCommand(rule.core),
      isSsh: ruleAllowsInboundSsh(rule.core, sshPort),
      isDuplicate,
      isPermanentRemoval: !inDesired,
      deferredRemoval: false,
    };
  });

  // Compute anchors per IP family (UFW stores IPv4 rules before IPv6 rules).
  const ipv4Kept: Array<{ fingerprint: string; desiredIndex: number; weight: number }> = [];
  const ipv6Kept: Array<{ fingerprint: string; desiredIndex: number; weight: number }> = [];
  for (const entry of live) {
    if (entry.isPermanentRemoval || entry.isDuplicate) continue;
    const desiredIndex = desiredIndexByFp.get(entry.fingerprint);
    if (desiredIndex === undefined) continue;
    const item = {
      fingerprint: entry.fingerprint,
      desiredIndex,
      weight: entry.isSsh ? 1000 : 1,
    };
    if (entry.ipv6) {
      ipv6Kept.push(item);
    } else {
      ipv4Kept.push(item);
    }
  }

  const anchorSet = new Set<string>([
    ...selectAnchoredFingerprints(ipv4Kept),
    ...selectAnchoredFingerprints(ipv6Kept),
  ]);

  const items: ApplyPlanItem[] = [];
  let sortOrder = 0;

  let activeSshCount = live.filter((entry) => entry.isSsh).length;

  // Phase 1: Remove duplicates and non-critical permanent removals (descending index order).
  // Defer deleting the last remaining SSH-allowing rule until after replacement rules are inserted.
  for (let i = live.length - 1; i >= 0; i -= 1) {
    const entry = live[i];
    if (!entry.isDuplicate && !entry.isPermanentRemoval) continue;

    if (entry.isPermanentRemoval && entry.isSsh && activeSshCount <= 1) {
      entry.deferredRemoval = true;
      continue;
    }

    if (entry.isSsh) {
      activeSshCount -= 1;
    }

    items.push({
      action: "REMOVE",
      fingerprint: entry.fingerprint,
      before: { core: entry.core, ui: {} },
      remoteCommand: buildUfwDeleteCommand(i + 1),
      sortOrder: sortOrder++,
    });
    live.splice(i, 1);
  }

  // Phase 2: Remove only out-of-order kept rules (not in anchorSet), descending index order.
  for (let i = live.length - 1; i >= 0; i -= 1) {
    const entry = live[i];
    if (entry.deferredRemoval) continue;
    if (anchorSet.has(entry.fingerprint)) continue;

    if (entry.isSsh) {
      activeSshCount -= 1;
    }

    items.push({
      action: "REMOVE",
      fingerprint: entry.fingerprint,
      before: { core: entry.core, ui: {} },
      remoteCommand: buildUfwDeleteCommand(i + 1),
      sortOrder: sortOrder++,
    });
    live.splice(i, 1);
  }

  // Phase 3: Insert new and repositioned rules in desired order using `ufw insert` where needed.
  const presentFingerprints = new Set(
    live.filter((entry) => !entry.deferredRemoval).map((entry) => entry.fingerprint),
  );

  for (let desiredIdx = 0; desiredIdx < desiredOrdered.length; desiredIdx += 1) {
    const row = desiredOrdered[desiredIdx];
    const fingerprint = resolveRuleFingerprint(row);
    if (presentFingerprints.has(fingerprint)) {
      continue;
    }

    const rowIpv6 = resolveIpVersionForUfwCommand(row.core);
    const nextAnchorIdx = live.findIndex((entry) => {
      if (entry.deferredRemoval) return false;
      if (entry.ipv6 !== rowIpv6) return false;
      const entryDesiredIdx = desiredIndexByFp.get(entry.fingerprint);
      return entryDesiredIdx !== undefined && entryDesiredIdx > desiredIdx;
    });

    const isUpdate = remoteMatchedSet.has(fingerprint);
    const newEntry: LiveEntry = {
      fingerprint,
      core: row.core,
      ipv6: rowIpv6,
      isSsh: ruleAllowsInboundSsh(row.core, sshPort),
      isDuplicate: false,
      isPermanentRemoval: false,
      deferredRemoval: false,
    };

    if (nextAnchorIdx !== -1) {
      items.push({
        action: isUpdate ? "UPDATE" : "ADD",
        fingerprint,
        after: toPlanAfter(row),
        remoteCommand: buildUfwInsertCommand(nextAnchorIdx + 1, row.core),
        sortOrder: sortOrder++,
      });
      live.splice(nextAnchorIdx, 0, newEntry);
    } else {
      items.push({
        action: isUpdate ? "UPDATE" : "ADD",
        fingerprint,
        after: toPlanAfter(row),
        remoteCommand: buildUfwAddCommand(row.core),
        sortOrder: sortOrder++,
      });

      if (!rowIpv6) {
        const firstIpv6Idx = live.findIndex((entry) => entry.ipv6);
        if (firstIpv6Idx !== -1) {
          live.splice(firstIpv6Idx, 0, newEntry);
        } else {
          live.push(newEntry);
        }
      } else {
        live.push(newEntry);
      }
    }

    presentFingerprints.add(fingerprint);
  }

  // Phase 4: Delete deferred SSH rules now that replacement rules are active in UFW.
  for (let i = live.length - 1; i >= 0; i -= 1) {
    const entry = live[i];
    if (!entry.deferredRemoval) continue;

    items.push({
      action: "REMOVE",
      fingerprint: entry.fingerprint,
      before: { core: entry.core, ui: {} },
      remoteCommand: buildUfwDeleteCommand(i + 1),
      sortOrder: sortOrder++,
    });
    live.splice(i, 1);
  }

  const addCount = items.filter((item) => item.action === "ADD").length;
  const updateCount = items.filter((item) => item.action === "UPDATE").length;

  return {
    items,
    summary: {
      addCount,
      removeCount: permanentRemoveCount,
      updateCount,
      orderResync,
    },
  };
}

export function hasApplyChanges(plan: ApplyPlan): boolean {
  return plan.items.length > 0;
}

export function rebuildApplyPlanAtConfirm(
  desired: UnifiedRuleRow[],
  remote: ParsedRemoteRule[],
  options?: BuildApplyPlanOptions,
): ApplyPlan {
  const diff = diffDesiredVsRemote(desired, remote);
  return buildApplyPlan(diff, desired, remote, options);
}
