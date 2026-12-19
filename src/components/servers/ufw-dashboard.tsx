"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { ApplyPreviewDialog } from "@/components/rules/apply-preview-dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { notifyOperationEnded, notifyOperationStarted } from "@/lib/operations/events";
import { useActionFailureState } from "@/lib/i18n/use-action-failure-state";
import { appendEmptyRule } from "@/lib/rules/add-rule";
import { cn } from "@/lib/utils";
import type { UnifiedRuleRow } from "@/types/rule";
import type { UfwDetectionResult } from "@/types/ufw";
import { previewApplyAction } from "@/server/actions/apply";
import { enableUfwAction, installUfwAction, loadUfwStateAction } from "@/server/actions/servers";

const dashboardActionButtonClass = "w-[160px] shrink-0";

type UfwDashboardProps = {
  serverId: string;
  snapshotId: string | null;
  initialState: UfwDetectionResult;
  rulesTotal: number;
  portFindingCount: number;
  sshHostKeyVerified: boolean;
  hasUnsavedEdits: () => boolean;
  rows: UnifiedRuleRow[];
  onRowsChange: (rows: UnifiedRuleRow[]) => void;
  resolveAllRows: () => Promise<UnifiedRuleRow[]>;
  onRulesRefresh: () => Promise<void>;
  portScanEnabled: boolean;
  onPortScanClick: () => void;
  isDockerHost: boolean;
};

export function UfwDashboard({
  serverId,
  snapshotId,
  initialState,
  rulesTotal,
  portFindingCount,
  sshHostKeyVerified,
  hasUnsavedEdits,
  rows,
  onRowsChange,
  resolveAllRows,
  onRulesRefresh,
  portScanEnabled,
  onPortScanClick,
  isDockerHost,
}: UfwDashboardProps) {
  const t = useTranslations("ufw");
  const tRules = useTranslations("rules.toolbar");
  const tPortScan = useTranslations("portScan");
  const tc = useTranslations("common");
  const [state, setState] = useState(initialState);
  const [loading, setLoading] = useState(false);
  const [statusChecked, setStatusChecked] = useState(false);
  const [sshReachable, setSshReachable] = useState<boolean | null>(null);
  const [refreshConfirmOpen, setRefreshConfirmOpen] = useState(false);
  const {
    message: operationError,
    showFailure: showOperationFailure,
    setMessage: setOperationError,
    clearMessage: clearOperationError,
  } = useActionFailureState();
  const [saveError, setSaveError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewSessionId, setPreviewSessionId] = useState<string | null>(null);
  const [previewSummary, setPreviewSummary] = useState<{
    addCount: number;
    removeCount: number;
    updateCount: number;
    dbSync?: boolean;
  } | null>(null);

  const snapshotSyncKey = `${serverId}:${snapshotId ?? "none"}:${initialState.read}`;
  const [prevSnapshotSyncKey, setPrevSnapshotSyncKey] = useState(snapshotSyncKey);
  if (snapshotSyncKey !== prevSnapshotSyncKey) {
    setPrevSnapshotSyncKey(snapshotSyncKey);
    if (state.read !== "unreadable") {
      setState(initialState);
    }
  }

  async function runRefresh() {
    setLoading(true);
    clearOperationError();
    notifyOperationStarted(serverId);

    try {
      const result = await loadUfwStateAction(serverId);
      setStatusChecked(true);

      if (!result.success) {
        setSshReachable(false);
        showOperationFailure(result, tc);
        return;
      }

      setSshReachable(true);
      setState(result.state);
      if (result.state.read === "unreadable") return;
      await onRulesRefresh();
    } catch (error) {
      setSshReachable(false);
      setOperationError(error instanceof Error ? error.message : "Refresh failed");
    } finally {
      notifyOperationEnded(serverId);
      setLoading(false);
    }
  }

  function requestRefresh() {
    if (hasUnsavedEdits()) {
      setRefreshConfirmOpen(true);
      return;
    }
    void runRefresh();
  }

  async function handlePreviewApply() {
    setLoading(true);
    setSaveError(null);
    try {
      const allRows = await resolveAllRows();
      const result = await previewApplyAction(serverId, allRows);
      if (!result.success) {
        setSaveError(result.error);
        return;
      }
      setPreviewSessionId(result.data.sessionId);
      setPreviewSummary(result.data.plan.summary);
      setPreviewOpen(true);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Save failed";
      setSaveError(message);
    } finally {
      setLoading(false);
    }
  }

  function handleAddRule() {
    onRowsChange(appendEmptyRule(rows, rulesTotal));
  }

  async function handleInstall() {
    setLoading(true);
    clearOperationError();
    notifyOperationStarted(serverId);
    try {
      const result = await installUfwAction(serverId);
      if (result.success) {
        const refreshResult = await loadUfwStateAction(serverId);
        setStatusChecked(true);
        if (!refreshResult.success) {
          setSshReachable(false);
          showOperationFailure(refreshResult, tc);
        } else {
          setSshReachable(true);
          setState(refreshResult.state);
          if (refreshResult.state.read !== "unreadable") {
            await onRulesRefresh();
          }
        }
      } else {
        setOperationError(result.message);
      }
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : "Install failed");
    } finally {
      notifyOperationEnded(serverId);
      setLoading(false);
    }
  }

  async function handleEnable() {
    setLoading(true);
    clearOperationError();
    notifyOperationStarted(serverId);
    try {
      const result = await enableUfwAction(serverId);
      if (result.success) {
        const refreshResult = await loadUfwStateAction(serverId);
        setStatusChecked(true);
        if (!refreshResult.success) {
          setSshReachable(false);
          showOperationFailure(refreshResult, tc);
        } else {
          setSshReachable(true);
          setState(refreshResult.state);
          if (refreshResult.state.read !== "unreadable") {
            await onRulesRefresh();
          }
        }
      } else {
        setOperationError(result.message);
      }
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : "Enable failed");
    } finally {
      notifyOperationEnded(serverId);
      setLoading(false);
    }
  }

  const installEnabled = statusChecked && sshReachable === true && state.read === "missing";
  const enableEnabled = statusChecked && sshReachable === true && state.read === "inactive";
  const showVerifiedStatus = statusChecked && sshReachable === true;
  const showCachedStatus = !showVerifiedStatus && (initialState.installed || initialState.active);

  function statusBadgeLabel(): string {
    if (showVerifiedStatus) {
      if (state.read === "active") return t("active");
      if (state.read === "inactive") return t("inactive");
      return "";
    }
    if (showCachedStatus) {
      return initialState.active ? t("cachedActive") : t("cachedInactive");
    }
    return "";
  }

  const statusBadgeActive = showVerifiedStatus ? state.read === "active" : initialState.active;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <div className="flex w-[160px] shrink-0 flex-col gap-1">
            <Button
              variant="outline"
              className="w-full"
              onClick={() => void requestRefresh()}
              disabled={loading}
            >
              {t("refreshStatus")}
            </Button>
            {statusBadgeLabel() ? (
              <div
                className={cn(
                  "w-full rounded-md py-1 text-center text-xs font-semibold",
                  statusBadgeActive ? "bg-green-600 text-white" : "bg-red-600 text-white",
                  showCachedStatus ? "opacity-80" : undefined,
                )}
              >
                {statusBadgeLabel()}
              </div>
            ) : null}
          </div>
          {state.read === "active" ? (
            <>
              <div className="flex w-[160px] shrink-0 flex-col gap-1">
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={handleAddRule}
                  disabled={loading}
                >
                  {tRules("addRule")}
                </Button>
                <div
                  className={cn(
                    "w-full rounded-md py-1 text-center text-xs font-semibold",
                    rulesTotal > 0 ? "bg-green-600 text-white" : "bg-red-600 text-white",
                  )}
                >
                  {t("tableRules", { count: rulesTotal })}
                </div>
              </div>
              <Button
                className={dashboardActionButtonClass}
                onClick={() => void handlePreviewApply()}
                disabled={loading || !sshHostKeyVerified}
              >
                {tRules("saveRules")}
              </Button>
            </>
          ) : null}
          {state.read === "missing" ? (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  className={cn(
                    dashboardActionButtonClass,
                    "border-yellow-400 bg-yellow-300 text-yellow-950 hover:bg-yellow-400 hover:text-yellow-950",
                  )}
                  disabled={loading || !installEnabled}
                >
                  {t("installUfw")}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{t("installTitle")}</AlertDialogTitle>
                  <AlertDialogDescription>{t("installDescription")}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{tc("cancel")}</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void handleInstall()}>
                    {t("confirmInstall")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : null}
          {state.read === "inactive" ? (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  className={cn(
                    dashboardActionButtonClass,
                    "border-yellow-400 bg-yellow-300 text-yellow-950 hover:bg-yellow-400 hover:text-yellow-950",
                  )}
                  disabled={loading || !enableEnabled}
                >
                  {t("enableUfw")}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{t("enableTitle")}</AlertDialogTitle>
                  <AlertDialogDescription>{t("enableDescription")}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{tc("cancel")}</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void handleEnable()}>
                    {t("confirmEnable")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : null}
        </div>

        {portScanEnabled ? (
          <div className="ml-auto flex flex-wrap gap-2">
            <div className="flex w-[160px] shrink-0 flex-col gap-1">
              <Button className="w-full" onClick={onPortScanClick} disabled={loading}>
                {tPortScan("scanButton")}
              </Button>
              <div
                className={cn(
                  "w-full rounded-md py-1 text-center text-xs font-semibold",
                  portFindingCount > 0 ? "bg-green-600 text-white" : "bg-red-600 text-white",
                )}
              >
                {tPortScan("portCount", { count: portFindingCount })}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {!statusChecked ? (
        <p className="text-sm text-muted-foreground">{t("refreshStatusHint")}</p>
      ) : null}
      {statusChecked && sshReachable === false ? (
        <p className="text-sm text-destructive">{t("sshUnavailable")}</p>
      ) : null}
      {statusChecked && sshReachable && state.read === "missing" ? (
        <p className="text-sm text-muted-foreground">{t("ufwNotInstalled")}</p>
      ) : null}
      {statusChecked && sshReachable && state.read === "inactive" ? (
        <p className="text-sm text-muted-foreground">{t("ufwInstalledInactive")}</p>
      ) : null}
      {statusChecked && sshReachable && state.read === "unreadable" ? (
        <p className="text-sm text-destructive">
          {t("statusUnreadable", {
            detail: state.status.rawStatus.replace(/\r/g, "").trim().slice(0, 500) || "—",
          })}
        </p>
      ) : null}
      {!sshHostKeyVerified ? (
        <p className="text-sm text-amber-700 dark:text-amber-400">{t("hostKeyUnverified")}</p>
      ) : null}
      {isDockerHost ? (
        <p className="text-sm text-amber-700 dark:text-amber-400">{t("dockerHostWarning")}</p>
      ) : null}

      {operationError ? <p className="text-sm text-destructive">{operationError}</p> : null}
      {saveError ? <p className="text-sm text-destructive">{saveError}</p> : null}

      <AlertDialog open={refreshConfirmOpen} onOpenChange={setRefreshConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("refreshDiscardTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("refreshDiscardDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tc("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setRefreshConfirmOpen(false);
                void runRefresh();
              }}
            >
              {t("confirmRefreshDiscard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ApplyPreviewDialog
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        sessionId={previewSessionId}
        serverId={serverId}
        summary={previewSummary}
        onCompleted={async () => {
          await onRulesRefresh();
        }}
      />
    </div>
  );
}
