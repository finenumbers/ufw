"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { Settings } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { OperationBanner } from "@/components/layout/operation-banner";
import { RulesImportExport } from "@/components/rules/rules-import-export";
import { RulesToolbar } from "@/components/rules/rules-toolbar";
import { ServerInitialSync } from "@/components/servers/server-initial-sync";
import { UfwDashboard } from "@/components/servers/ufw-dashboard";
import { Button } from "@/components/ui/button";
import { OPERATION_ENDED_EVENT, OPERATION_STARTED_EVENT } from "@/lib/operations/events";
import type { PortScanView } from "@/types/port-scan";
import type { UnifiedRuleRow } from "@/types/rule";
import type { UfwDetectionResult } from "@/types/ufw";
import { formatServerEndpoint } from "@/lib/server-path";
import { isDockerHostAlias } from "@/lib/validations/ssh-host";
import { getRulesViewPageAction } from "@/server/actions/rules";

const RulesGroupSection = dynamic(
  () =>
    import("@/components/rules/rules-group-section").then((module) => ({
      default: module.RulesGroupSection,
    })),
  { ssr: false },
);

const PortScanPanel = dynamic(
  () =>
    import("@/components/servers/port-scan-panel").then((module) => ({
      default: module.PortScanPanel,
    })),
  { ssr: false },
);

type ServerDetailViewProps = {
  server: {
    id: string;
    name: string;
    host: string;
    port: number;
    username: string;
  };
  editHref: string;
  snapshotId: string | null;
  ufwState: UfwDetectionResult;
  needsSync: boolean;
  sshHostKeyVerified: boolean;
  portFindingCount: number;
  initialPortScan: PortScanView | null;
  initialRows: UnifiedRuleRow[];
  initialTotal: number;
  initialHasMore: boolean;
  initialNextOffset: number;
  initialInterfaceOptions: string[];
  rulesAvailable: boolean;
  rulesUnavailableMessage: string;
  portScanEnabled: boolean;
};

function sortRows(rows: UnifiedRuleRow[]): UnifiedRuleRow[] {
  return [...rows].sort((a, b) => a.sortOrder - b.sortOrder);
}

export function ServerDetailView({
  server,
  editHref,
  snapshotId,
  ufwState,
  needsSync,
  sshHostKeyVerified,
  portFindingCount: initialPortFindingCount,
  initialPortScan,
  initialRows,
  initialTotal,
  initialHasMore,
  initialNextOffset,
  initialInterfaceOptions,
  rulesAvailable,
  rulesUnavailableMessage,
  portScanEnabled,
}: ServerDetailViewProps) {
  const router = useRouter();
  const tServers = useTranslations("servers");
  const [portScanStartToken, setPortScanStartToken] = useState(0);
  const [portFindingCount, setPortFindingCount] = useState(initialPortFindingCount);
  const [rows, setRows] = useState(() => sortRows(initialRows));
  const [total, setTotal] = useState(initialTotal);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [nextOffset, setNextOffset] = useState(initialNextOffset);
  const [loadingMore, setLoadingMore] = useState(false);
  const [optionsRefreshKey, setOptionsRefreshKey] = useState(0);
  const [importError, setImportError] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);

  const loadingMoreRef = useRef(false);
  const rowsRef = useRef(rows);
  const nextOffsetRef = useRef(nextOffset);
  const rowsDirtyRef = useRef(false);
  const operationActiveCountRef = useRef(0);

  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  useEffect(() => {
    nextOffsetRef.current = nextOffset;
  }, [nextOffset]);

  useEffect(() => {
    function handleBeforeUnload(event: BeforeUnloadEvent) {
      if (!rowsDirtyRef.current) {
        return;
      }
      event.preventDefault();
      event.returnValue = "";
    }

    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, []);

  useEffect(() => {
    function matchesCurrentServer(event: Event): boolean {
      const detail = (event as CustomEvent<{ serverId?: string }>).detail;
      return !detail?.serverId || detail.serverId === server.id;
    }

    function handleOperationStarted(event: Event) {
      if (!matchesCurrentServer(event)) {
        return;
      }
      operationActiveCountRef.current += 1;
    }

    function handleOperationEnded(event: Event) {
      if (!matchesCurrentServer(event)) {
        return;
      }
      operationActiveCountRef.current = Math.max(0, operationActiveCountRef.current - 1);
      router.refresh();
    }

    window.addEventListener(OPERATION_STARTED_EVENT, handleOperationStarted);
    window.addEventListener(OPERATION_ENDED_EVENT, handleOperationEnded);
    return () => {
      window.removeEventListener(OPERATION_STARTED_EVENT, handleOperationStarted);
      window.removeEventListener(OPERATION_ENDED_EVENT, handleOperationEnded);
    };
  }, [router, server.id]);

  useEffect(() => {
    if (operationActiveCountRef.current > 0) {
      return;
    }
    setPortFindingCount(initialPortFindingCount);
  }, [initialPortFindingCount]);

  useEffect(() => {
    if (
      rowsDirtyRef.current ||
      operationActiveCountRef.current > 0 ||
      loadingMoreRef.current ||
      nextOffsetRef.current > initialNextOffset
    ) {
      return;
    }
    setRows(sortRows(initialRows));
    setTotal(initialTotal);
    setHasMore(initialHasMore);
    setNextOffset(initialNextOffset);
  }, [initialRows, initialTotal, initialHasMore, initialNextOffset]);

  const handleRowsChange = useCallback((next: UnifiedRuleRow[]) => {
    rowsDirtyRef.current = true;
    setRows(next);
  }, []);

  const refreshRules = useCallback(async () => {
    const page = await getRulesViewPageAction(server.id, 0);
    rowsDirtyRef.current = false;
    setRows(sortRows(page.rows));
    setTotal(page.total);
    setHasMore(page.hasMore);
    setNextOffset(page.nextOffset);
    setOptionsRefreshKey((value) => value + 1);
    setImportError(null);
    setImportNotice(null);
  }, [server.id]);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || !hasMore) {
      return;
    }

    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await getRulesViewPageAction(server.id, nextOffset);
      setRows((previous) => {
        const existingIds = new Set(previous.map((row) => row.clientRowId));
        const pendingLocal = previous.filter((row) => row.isPendingSave);
        const persisted = previous.filter((row) => !row.isPendingSave);
        const incoming = page.rows.filter((row) => !existingIds.has(row.clientRowId));
        const combinedPersisted = sortRows([...persisted, ...incoming]);
        const baseSort = Math.max(
          page.total,
          combinedPersisted.reduce((max, row) => Math.max(max, row.sortOrder), -1) + 1,
        );
        const shiftedPending = pendingLocal.map((row, index) => ({
          ...row,
          sortOrder: baseSort + index,
        }));
        return [...combinedPersisted, ...shiftedPending];
      });
      setTotal(page.total);
      setHasMore(page.hasMore);
      setNextOffset(page.nextOffset);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [server.id, nextOffset, hasMore]);

  const resolveAllRows = useCallback(async (): Promise<UnifiedRuleRow[]> => {
    if (!hasMore) {
      return rowsRef.current;
    }

    const current = rowsRef.current;
    const pendingLocal = current.filter((row) => row.isPendingSave);
    const persisted = current.filter((row) => !row.isPendingSave);
    const loadedIds = new Set(current.map((row) => row.clientRowId));
    let offset = nextOffset;

    while (true) {
      const page = await getRulesViewPageAction(server.id, offset);
      for (const row of page.rows) {
        if (!loadedIds.has(row.clientRowId)) {
          persisted.push(row);
          loadedIds.add(row.clientRowId);
        }
      }
      if (!page.hasMore) {
        break;
      }
      offset = page.nextOffset;
    }

    const ordered = [...sortRows(persisted), ...pendingLocal];
    return ordered.map((row, index) => ({
      ...row,
      sortOrder: index,
    }));
  }, [server.id, nextOffset, hasMore]);

  const handlePortScanUpdated = useCallback((scan: PortScanView) => {
    setPortFindingCount(scan.summary?.openCount ?? scan.findings.length);
  }, []);

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-2xl font-semibold">{server.name}</h2>
            <p className="text-sm text-muted-foreground">
              {server.username}@{formatServerEndpoint(server.host, server.port)}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {rulesAvailable ? (
              <RulesImportExport
                serverId={server.id}
                rows={rows}
                resolveAllRows={resolveAllRows}
                hasUnsavedEdits={() => rowsDirtyRef.current}
                onImportSuccess={refreshRules}
                onStatusChange={({ error, notice }) => {
                  setImportError(error);
                  setImportNotice(notice);
                }}
              />
            ) : null}
            <Button asChild variant="outline" size="icon" aria-label={tServers("editServer")}>
              <Link href={editHref}>
                <Settings className="h-4 w-4" />
              </Link>
            </Button>
          </div>
        </div>
        {importError ? <p className="text-sm text-destructive">{importError}</p> : null}
        {importNotice ? <p className="text-sm text-muted-foreground">{importNotice}</p> : null}
      </div>

      <OperationBanner serverId={server.id} />
      {needsSync ? <ServerInitialSync serverId={server.id} needsSync={needsSync} /> : null}
      <UfwDashboard
        serverId={server.id}
        snapshotId={snapshotId}
        initialState={ufwState}
        rulesTotal={Math.max(total, rows.length)}
        portFindingCount={portFindingCount}
        sshHostKeyVerified={sshHostKeyVerified}
        hasUnsavedEdits={() => rowsDirtyRef.current}
        rows={rows}
        onRowsChange={handleRowsChange}
        resolveAllRows={resolveAllRows}
        onRulesRefresh={refreshRules}
        portScanEnabled={portScanEnabled}
        onPortScanClick={() => setPortScanStartToken((value) => value + 1)}
        isDockerHost={isDockerHostAlias(server.host)}
      />

      {rulesAvailable ? (
        <div className="space-y-4">
          <RulesToolbar />
          <RulesGroupSection
            serverId={server.id}
            rows={rows}
            onChange={handleRowsChange}
            initialInterfaceOptions={initialInterfaceOptions}
            optionsRefreshKey={optionsRefreshKey}
            total={total}
            hasMore={hasMore}
            loadingMore={loadingMore}
            onLoadMore={loadMore}
          />
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{rulesUnavailableMessage}</p>
      )}

      {portScanEnabled ? (
        <PortScanPanel
          serverId={server.id}
          initialScan={initialPortScan}
          startToken={portScanStartToken}
          onScanUpdated={handlePortScanUpdated}
        />
      ) : null}
    </div>
  );
}
