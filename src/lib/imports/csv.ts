import Papa from "papaparse";

import { assertImportRowCount } from "@/lib/imports/import-limits";
import { normalizeImportRow } from "@/lib/imports/normalize-row";
import type { ImportRuleRow } from "@/lib/validations/import";

export function parseCsvRules(content: string): ImportRuleRow[] {
  const parsed = Papa.parse<Record<string, string>>(content, {
    header: true,
    skipEmptyLines: "greedy",
  });

  if (parsed.errors.length > 0) {
    throw new Error(parsed.errors[0]?.message ?? "CSV parse error");
  }

  assertImportRowCount(parsed.data.length);

  if (parsed.data.length > 0) {
    const headers = (parsed.meta.fields ?? []).map((field) => field.trim().toLowerCase());
    if (!headers.includes("action")) {
      throw new Error("CSV header must include an 'action' column");
    }
  }

  return parsed.data.map((row) => normalizeImportRow(row));
}
