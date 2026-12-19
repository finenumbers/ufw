import { assertImportRowCount, MAX_IMPORT_ROWS } from "@/lib/imports/import-limits";
import { normalizeImportRow } from "@/lib/imports/normalize-row";
import type { ImportRuleRow } from "@/lib/validations/import";

export async function parseXlsxRules(content: ArrayBuffer): Promise<ImportRuleRow[]> {
  const { readSheet, SheetNotFoundError } = await import(
    "read-excel-file/universal-single-thread"
  );

  let sheetRows: unknown[][];
  try {
    sheetRows = await readSheet(content, 1);
  } catch (error) {
    if (error instanceof SheetNotFoundError) {
      throw new Error("XLSX file has no sheets");
    }
    throw error;
  }

  if (sheetRows.length === 0) {
    return [];
  }

  const dataRowCount = Math.max(0, sheetRows.length - 1);
  assertImportRowCount(dataRowCount);

  const headerRow = sheetRows[0] ?? [];
  const headers = headerRow.map((cell) =>
    cell === null || cell === undefined ? "" : String(cell).trim(),
  );

  const objects: Record<string, unknown>[] = [];
  for (const row of sheetRows.slice(1)) {
    const record: Record<string, unknown> = {};
    let hasValue = false;

    for (let i = 0; i < headers.length; i += 1) {
      const key = headers[i];
      const value = row[i];
      if (!key || value === null || value === undefined || value === "") {
        continue;
      }
      record[key] = value;
      hasValue = true;
    }

    if (hasValue) {
      objects.push(record);
    }
  }

  if (objects.length > MAX_IMPORT_ROWS) {
    assertImportRowCount(objects.length);
  }

  return objects.map((row) => normalizeImportRow(row));
}
