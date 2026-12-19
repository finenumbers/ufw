import assert from "node:assert/strict";
import test from "node:test";

import { appendEmptyRule } from "@/lib/rules/add-rule";
import type { UnifiedRuleRow } from "@/types/rule";

function makeRow(sortOrder: number): UnifiedRuleRow {
  return {
    clientRowId: `row-${sortOrder}`,
    fingerprint: `fp-${sortOrder}`,
    sortOrder,
    core: {
      action: "ALLOW",
      direction: "IN",
      interface: null,
      protocol: "TCP",
      fromAddress: "any",
      fromPort: null,
      toAddress: "any",
      toPort: String(8000 + sortOrder),
      appName: null,
      logMode: "NONE",
      ruleComment: null,
      ipv6: false,
    },
    ui: { group: null, name: null, notes: null },
    originState: "MATCHED",
    sources: { remote: true, local: true, draft: false },
  };
}

test("appendEmptyRule assigns sortOrder past both total and max loaded sortOrder", () => {
  const loaded = [makeRow(0), makeRow(1), makeRow(2)];
  const withAdded = appendEmptyRule(loaded, 150);
  assert.equal(withAdded.length, 4);
  assert.equal(withAdded[3]?.sortOrder, 150);

  const withSecond = appendEmptyRule(withAdded, 150);
  assert.equal(withSecond[4]?.sortOrder, 151);
});
