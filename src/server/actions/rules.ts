"use server";

import { revalidatePath } from "next/cache";

import { requireUserId, requireUserIdForAction } from "@/lib/auth/require-user";
import { assertRateLimit } from "@/lib/rate-limit";
import type { UnifiedRuleRow } from "@/types/rule";
import { getServerPath } from "@/lib/server-path";
import { buildUnifiedRulesViewPage } from "@/server/services/rules-view.service";
import { importRulesToDraft } from "@/server/services/import.service";
import { getDistinctRuleTableMetadata } from "@/server/services/draft.service";
import { getSnapshotInterfaceOptions } from "@/server/services/snapshot.service";
import {
  detectImportFormat,
  parseImportFile,
} from "@/lib/imports/normalize-import";
import { assertImportFileSize } from "@/lib/imports/import-limits";
import { validateImportedRuleRows } from "@/lib/validations/import";
import { TABLE_PAGE_SIZE } from "@/lib/pagination/table-page-size";

function revalidateServerPaths(serverId: string) {
  revalidatePath(getServerPath(serverId));
  revalidatePath(getServerPath(serverId, "/edit"));
}

export async function getRulesViewPageAction(
  serverId: string,
  offset = 0,
): Promise<Awaited<ReturnType<typeof buildUnifiedRulesViewPage>>> {
  const userId = await requireUserId();
  return buildUnifiedRulesViewPage(serverId, userId, offset, TABLE_PAGE_SIZE);
}

export async function getRuleTableOptionsAction(
  serverId: string,
  options?: { includeInterfaces?: boolean },
): Promise<{ groups: string[]; names: string[]; interfaces?: string[] }> {
  const userId = await requireUserId();
  if (options?.includeInterfaces) {
    const [metadata, interfaces] = await Promise.all([
      getDistinctRuleTableMetadata(serverId, userId),
      getSnapshotInterfaceOptions(serverId),
    ]);
    return { ...metadata, interfaces };
  }
  return getDistinctRuleTableMetadata(serverId, userId);
}

export async function importRulesAction(
  serverId: string,
  formData: FormData,
): Promise<
  | { success: true; rows: UnifiedRuleRow[]; duplicateCount: number; overlapCount: number }
  | { success: false; error: string }
> {
  const auth = await requireUserIdForAction();
  if (!auth.ok) {
    return auth.failure;
  }

  const rateLimit = assertRateLimit(`import:${auth.userId}`, { limit: 10, windowMs: 60_000 });
  if (!rateLimit.allowed) {
    return { success: false, error: "Too many import attempts. Please try again later." };
  }

  const file = formData.get("file");

  if (!(file instanceof File)) {
    return { success: false, error: "No file provided" };
  }

  try {
    assertImportFileSize(file.size);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Import file is too large";
    return { success: false, error: message };
  }

  const format = detectImportFormat(file.name);
  if (!format) {
    return { success: false, error: "Unsupported file format" };
  }

  try {
    const content =
      format === "xlsx"
        ? await file.arrayBuffer()
        : await file.text();

    const imported = await parseImportFile(content, format);
    const validationError = validateImportedRuleRows(imported);
    if (validationError) {
      return { success: false, error: validationError };
    }

    const { rows, duplicateCount, overlapCount } = await importRulesToDraft(
      serverId,
      auth.userId,
      imported,
    );
    await revalidateServerPaths(serverId);
    return { success: true, rows, duplicateCount, overlapCount };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Import failed";
    return { success: false, error: message };
  }
}
