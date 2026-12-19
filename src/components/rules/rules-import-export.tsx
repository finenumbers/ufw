"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { downloadRulesExport } from "@/lib/exports/rules-export";
import type { UnifiedRuleRow } from "@/types/rule";
import { importRulesAction } from "@/server/actions/rules";

type RulesImportExportProps = {
  serverId: string;
  rows: UnifiedRuleRow[];
  resolveAllRows?: () => Promise<UnifiedRuleRow[]>;
  hasUnsavedEdits?: () => boolean;
  onImportSuccess?: () => void | Promise<void>;
  onStatusChange?: (status: { error: string | null; notice: string | null }) => void;
};

export function RulesImportExport({
  serverId,
  rows,
  resolveAllRows,
  hasUnsavedEdits,
  onImportSuccess,
  onStatusChange,
}: RulesImportExportProps) {
  const t = useTranslations("rules.toolbar");
  const tc = useTranslations("common");
  const fileRef = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  async function handleImport(file: File) {
    setLoading(true);
    onStatusChange?.({ error: null, notice: null });

    try {
      const formData = new FormData();
      formData.append("file", file);
      const result = await importRulesAction(serverId, formData);

      if (!result.success) {
        onStatusChange?.({ error: result.error, notice: null });
        return;
      }

      await onImportSuccess?.();
      const notices: string[] = [];
      if (result.duplicateCount > 0) {
        notices.push(t("importDuplicatesSkipped", { count: result.duplicateCount }));
      }
      if (result.overlapCount > 0) {
        notices.push(t("importAddressOverlapDetected", { count: result.overlapCount }));
      }
      onStatusChange?.({
        error: null,
        notice: notices.length > 0 ? notices.join(" ") : null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Import failed";
      onStatusChange?.({ error: message, notice: null });
    } finally {
      setLoading(false);
    }
  }

  async function handleExport() {
    setLoading(true);
    onStatusChange?.({ error: null, notice: null });
    try {
      const exportRows = resolveAllRows ? await resolveAllRows() : rows;
      await downloadRulesExport(exportRows);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Export failed";
      onStatusChange?.({ error: message, notice: null });
    } finally {
      setLoading(false);
    }
  }

  function requestImport() {
    if (hasUnsavedEdits?.()) {
      setConfirmOpen(true);
      return;
    }
    fileRef.current?.click();
  }

  return (
    <>
      <Input
        ref={fileRef}
        type="file"
        accept=".csv,.xlsx,.json"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) {
            void handleImport(file);
          }
          event.target.value = "";
        }}
      />
      <Button variant="secondary" onClick={requestImport} disabled={loading}>
        {t("import")}
      </Button>
      <Button variant="secondary" onClick={() => void handleExport()} disabled={loading}>
        {t("export")}
      </Button>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("importDiscardTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("importDiscardDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tc("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmOpen(false);
                fileRef.current?.click();
              }}
            >
              {t("confirmImportDiscard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
