import type { ApplyItemAction } from "@prisma/client";

import { computeFingerprint } from "@/lib/ufw/fingerprint";
import type { RuleCore, RuleUiMetadata, UnifiedRuleRow } from "@/types/rule";
import type { ParsedRemoteRule } from "@/types/ufw";

export type DiffItem = {
  action: ApplyItemAction;
  fingerprint: string;
  before?: { core: RuleCore; ui: RuleUiMetadata };
  after?: { core: RuleCore; ui: RuleUiMetadata };
  remoteRuleNumber?: number;
};

export type DiffResult = {
  items: DiffItem[];
  summary: {
    addCount: number;
    removeCount: number;
    updateCount: number;
  };
};

function toUi(row: UnifiedRuleRow): RuleUiMetadata {
  return {
    group: row.ui.group,
    name: row.ui.name,
    notes: row.ui.notes,
  };
}

export function resolveRuleFingerprint(row: UnifiedRuleRow): string {
  return row.fingerprint || computeFingerprint(row.core);
}

export function getDesiredOrderedRules(desired: UnifiedRuleRow[]): UnifiedRuleRow[] {
  const ordered = desired
    .filter((row) => !row.isDeleted)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  const seen = new Set<string>();
  return ordered.filter((row) => {
    const fingerprint = resolveRuleFingerprint(row);
    if (seen.has(fingerprint)) {
      return false;
    }
    seen.add(fingerprint);
    return true;
  });
}

function getDesiredFingerprintOrder(desired: UnifiedRuleRow[]): string[] {
  return getDesiredOrderedRules(desired).map((row) => resolveRuleFingerprint(row));
}

function getRemoteFingerprintOrder(remote: ParsedRemoteRule[]): string[] {
  const seen = new Set<string>();
  return [...remote]
    .sort((a, b) => (a.ruleNumber ?? 0) - (b.ruleNumber ?? 0))
    .filter((rule) => {
      if (seen.has(rule.fingerprint)) {
        return false;
      }
      seen.add(rule.fingerprint);
      return true;
    })
    .map((rule) => rule.fingerprint);
}

function sequencesEqual(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

export function needsOrderResync(
  desired: UnifiedRuleRow[],
  remote: ParsedRemoteRule[],
): boolean {
  const desiredOrder = getDesiredFingerprintOrder(desired);
  if (desiredOrder.length === 0) return false;

  const desiredSet = new Set(desiredOrder);
  const remoteSet = new Set(remote.map((rule) => rule.fingerprint));
  const projectedOrder = [
    ...getRemoteFingerprintOrder(remote).filter((fingerprint) => desiredSet.has(fingerprint)),
    ...desiredOrder.filter((fingerprint) => !remoteSet.has(fingerprint)),
  ];

  return !sequencesEqual(desiredOrder, projectedOrder);
}

export function diffDesiredVsRemote(
  desired: UnifiedRuleRow[],
  remote: ParsedRemoteRule[],
): DiffResult {
  const activeDesired = getDesiredOrderedRules(desired);
  const desiredMap = new Map(activeDesired.map((row) => [resolveRuleFingerprint(row), row]));
  const sortedRemote = [...remote].sort((a, b) => (a.ruleNumber ?? 0) - (b.ruleNumber ?? 0));
  const remoteMap = new Map<string, ParsedRemoteRule>();

  const items: DiffItem[] = [];

  for (const remoteRule of sortedRemote) {
    const fingerprint = remoteRule.fingerprint;
    if (!desiredMap.has(fingerprint)) {
      items.push({
        action: "REMOVE",
        fingerprint,
        before: { core: remoteRule.core, ui: {} },
        remoteRuleNumber: remoteRule.ruleNumber,
      });
      continue;
    }

    if (remoteMap.has(fingerprint)) {
      // Remove duplicate remote instances of an already-matched rule
      items.push({
        action: "REMOVE",
        fingerprint,
        before: { core: remoteRule.core, ui: {} },
        remoteRuleNumber: remoteRule.ruleNumber,
      });
      continue;
    }

    remoteMap.set(fingerprint, remoteRule);
  }

  for (const [fingerprint, desiredRow] of desiredMap) {
    const remoteRule = remoteMap.get(fingerprint);
    if (!remoteRule) {
      items.push({
        action: "ADD",
        fingerprint,
        after: { core: desiredRow.core, ui: toUi(desiredRow) },
      });
    }
  }

  const addCount = items.filter((item) => item.action === "ADD").length;
  const removeCount = items.filter((item) => item.action === "REMOVE").length;
  const updateCount = needsOrderResync(desired, remote)
    ? activeDesired.filter((row) => remoteMap.has(resolveRuleFingerprint(row))).length
    : 0;

  return {
    items,
    summary: {
      addCount,
      removeCount,
      updateCount,
    },
  };
}
