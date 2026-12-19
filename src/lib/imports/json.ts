import { assertImportRowCount } from "@/lib/imports/import-limits";
import { normalizeImportRow } from "@/lib/imports/normalize-row";
import type { ImportRuleRow } from "@/lib/validations/import";

export function parseJsonRules(content: string): ImportRuleRow[] {
  const data = JSON.parse(content) as unknown;

  if (!Array.isArray(data)) {
    throw new Error("JSON import must be an array of rules");
  }

  assertImportRowCount(data.length);

  return data.map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error("Each JSON rule entry must be an object");
    }
    return normalizeImportRow(row as Record<string, unknown>);
  });
}
