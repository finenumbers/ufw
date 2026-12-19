import { generateId } from "@/lib/utils";
import type { UnifiedRuleRow } from "@/types/rule";

export function appendEmptyRule(rows: UnifiedRuleRow[], total?: number): UnifiedRuleRow[] {
  const maxLoadedSortOrder = rows.reduce((max, row) => Math.max(max, row.sortOrder), -1);
  const nextSortOrder = Math.max(total ?? 0, maxLoadedSortOrder + 1);

  return [
    ...rows,
    {
      clientRowId: generateId(),
      fingerprint: "",
      sortOrder: nextSortOrder,
      core: {
        action: "ALLOW",
        direction: "IN",
        interface: null,
        protocol: null,
        fromAddress: null,
        fromPort: null,
        toAddress: "any",
        toPort: null,
        appName: null,
        logMode: "NONE",
        ruleComment: null,
        ipv6: false,
      },
      ui: { group: null, name: null, notes: null },
      originState: "DRAFT_ONLY",
      sources: { remote: false, local: false, draft: true },
      isPendingSave: true,
    },
  ];
}
