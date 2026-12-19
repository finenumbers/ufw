import { normalizeAddress } from "@/lib/ufw/types";
import type { RuleCore } from "@/types/rule";
import type { ImportRuleRow } from "@/lib/validations/import";

/** Align imported row fields with remote UFW parser defaults so fingerprints match. */
export function alignImportCoreWithRemote(row: ImportRuleRow): RuleCore {
  const direction = row.direction ?? "IN";

  const fromAddress = row.fromAddress?.trim()
    ? normalizeAddress(row.fromAddress)
    : normalizeAddress("anywhere");
  const toAddress = row.toAddress?.trim()
    ? normalizeAddress(row.toAddress)
    : normalizeAddress("anywhere");

  return {
    action: row.action,
    direction,
    interface: row.interface ?? null,
    protocol: row.protocol ?? null,
    fromAddress,
    fromPort: row.fromPort ?? null,
    toAddress,
    toPort: row.toPort ?? null,
    appName: row.appName ?? null,
    logMode: row.logMode ?? "NONE",
    ruleComment: row.ruleComment ?? null,
    ipv6: row.ipv6 ?? false,
  };
}
