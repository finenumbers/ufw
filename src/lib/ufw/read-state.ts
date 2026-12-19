import { readUfwStatusLine } from "@/lib/ufw/parser";
import type { ParsedRemoteRule, UfwDetectionResult, UfwReadState } from "@/types/ufw";

export const UFW_STATUS_UNREADABLE = "UFW_STATUS_UNREADABLE";

const RULE_ACTION = /\b(?:ALLOW|DENY|REJECT|LIMIT)\b/;
const NUMBERED_RULE_LINE = /^\[\s*\d+\]/;

export function outputLooksLikeUfwRules(rawStatus: string): boolean {
  return RULE_ACTION.test(rawStatus);
}

export function countNumberedRuleLines(rawStatus: string): number {
  let count = 0;
  for (const line of rawStatus.split(/\r?\n/)) {
    if (NUMBERED_RULE_LINE.test(line.trim())) {
      count += 1;
    }
  }
  return count;
}

function isSudoFailure(rawStatus: string): boolean {
  return (
    /sudo:\s*(?:command not found|a password is required|a terminal is required|no tty present|sorry, try again|\d+\s+incorrect password|not in the sudoers|permission denied|effective uid is not 0|unknown user|no askpass program)/i.test(
      rawStatus,
    ) ||
    /\[sudo\]\s*password for\b/i.test(rawStatus) ||
    /is not in the sudoers file/i.test(rawStatus)
  );
}

export function isUfwBinaryMissing(rawStatus: string): boolean {
  if (isSudoFailure(rawStatus)) return false;

  return (
    /ufw:\s*command not found/i.test(rawStatus) ||
    /\/(?:usr\/sbin|sbin)\/ufw:\s*No such file or directory/i.test(rawStatus)
  );
}

export function classifyMissingStatus(
  rawStatus: string,
  binaryPresent: boolean,
): "missing" | "unreadable" {
  if (isSudoFailure(rawStatus)) return "unreadable";
  if (isUfwBinaryMissing(rawStatus)) return "missing";
  if (!binaryPresent && /UFW not installed/i.test(rawStatus)) return "missing";
  if (!binaryPresent && !rawStatus.trim()) return "missing";
  return "unreadable";
}

export function classifyParsedStatus(
  rawStatus: string,
  rules: ParsedRemoteRule[],
  binaryPresent: boolean,
): UfwReadState {
  const line = readUfwStatusLine(rawStatus);
  if (line === "inactive") return "inactive";
  if (line === "active") {
    if (outputLooksLikeUfwRules(rawStatus) && rules.length === 0) return "unreadable";
    const numberedLines = countNumberedRuleLines(rawStatus);
    if (numberedLines > 0 && rules.length !== numberedLines) return "unreadable";
    return "active";
  }
  return classifyMissingStatus(rawStatus, binaryPresent);
}

export function flagsForRead(read: UfwReadState): { installed: boolean; active: boolean } {
  return {
    installed: read === "active" || read === "inactive",
    active: read === "active",
  };
}

export function ufwStatusDetail(rawStatus: string, limit = 500): string {
  const cleaned = rawStatus.replace(/\r/g, "").trim();
  if (!cleaned) return "";
  if (cleaned.length <= limit) return cleaned;
  return `${cleaned.slice(0, limit)}…`;
}

export function assertUfwStatusAllowsPlan(detection: UfwDetectionResult): void {
  if (detection.read === "inactive") return;

  if (detection.read === "active") {
    if (detection.rules.some((rule) => rule.ruleNumber == null)) {
      throw new Error(UFW_STATUS_UNREADABLE);
    }
    return;
  }

  if (detection.read === "missing") {
    throw new Error("UFW is not installed on this server");
  }

  const detail = ufwStatusDetail(detection.status.rawStatus);
  throw new Error(`UFW status could not be read: ${detail || "empty output"}`);
}

export function snapshotBlockedReason(read: UfwReadState): string | null {
  if (read === "active") return null;
  if (read === "inactive") {
    return "UFW is inactive, so status has no rule list to snapshot";
  }
  if (read === "missing") return "UFW is not installed on this server";
  return "UFW status could not be read";
}
