"use client";

import { useCallback, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { Badge } from "@/components/ui/badge";
import { resolveOperationText } from "@/lib/i18n/operations";
import { useInfiniteScroll } from "@/lib/hooks/use-infinite-scroll";
import { TABLE_PAGE_SIZE } from "@/lib/pagination/table-page-size";
import {
  getAuditEventsPageAction,
  getOperationLogsPageAction,
} from "@/server/actions/operations";
import { operationTypeToKey, parseOperationMetadata } from "@/types/operation";

type OperationLogItem = {
  id: string;
  createdAt: string | Date;
  type: string;
  status: string;
  message: string | null;
  metadata: unknown;
};

type AuditEventItem = {
  id: string;
  createdAt: string | Date;
  action: string;
  entityType: string | null;
  entityId: string | null;
  user: { name: string | null; email: string | null } | null;
};

type OperationsHistoryProps = {
  initialLogs: OperationLogItem[];
  initialLogsTotal: number;
  initialAudits: AuditEventItem[];
  initialAuditsTotal: number;
};

function formatTime(value: string | Date) {
  return new Date(value).toLocaleString();
}

function appendUniqueById<T extends { id: string }>(previous: T[], incoming: T[]): T[] {
  const seen = new Set(previous.map((item) => item.id));
  const merged = [...previous];
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

function InfiniteScrollSentinel({
  colSpan,
  hasMore,
  loading,
  onLoadMore,
  loadingLabel,
  scrollLabel,
}: {
  colSpan: number;
  hasMore: boolean;
  loading: boolean;
  onLoadMore: () => void | Promise<void>;
  loadingLabel: string;
  scrollLabel: string;
}) {
  const sentinelRef = useInfiniteScroll(onLoadMore, hasMore, loading);

  if (!hasMore) {
    return null;
  }

  return (
    <tr ref={sentinelRef}>
      <td colSpan={colSpan} className="px-3 py-3 text-center text-muted-foreground">
        {loading ? loadingLabel : scrollLabel}
      </td>
    </tr>
  );
}

export function OperationsHistory({
  initialLogs,
  initialLogsTotal,
  initialAudits,
  initialAuditsTotal,
}: OperationsHistoryProps) {
  const t = useTranslations("operationsPage");
  const to = useTranslations("operations");
  const tc = useTranslations("common");

  const translateOperation = (key: string, values?: Record<string, string | number>) =>
    to(key as never, values as never);

  const [logs, setLogs] = useState(initialLogs);
  const [logsTotal, setLogsTotal] = useState(initialLogsTotal);
  const [logsExhausted, setLogsExhausted] = useState(false);
  const [logsLoading, setLogsLoading] = useState(false);
  const logsLoadingRef = useRef(false);
  const logsPageRef = useRef(1);
  const logsHasMore = !logsExhausted && logs.length < logsTotal;

  const [audits, setAudits] = useState(initialAudits);
  const [auditsTotal, setAuditsTotal] = useState(initialAuditsTotal);
  const [auditsExhausted, setAuditsExhausted] = useState(false);
  const [auditsLoading, setAuditsLoading] = useState(false);
  const auditsLoadingRef = useRef(false);
  const auditsPageRef = useRef(1);
  const auditsHasMore = !auditsExhausted && audits.length < auditsTotal;

  const [prevLogsProps, setPrevLogsProps] = useState({ initialLogs, initialLogsTotal });
  if (
    prevLogsProps.initialLogs !== initialLogs ||
    prevLogsProps.initialLogsTotal !== initialLogsTotal
  ) {
    setPrevLogsProps({ initialLogs, initialLogsTotal });
    setLogs(initialLogs);
    setLogsTotal(initialLogsTotal);
    setLogsExhausted(false);
    logsPageRef.current = 1;
  }

  const [prevAuditsProps, setPrevAuditsProps] = useState({ initialAudits, initialAuditsTotal });
  if (
    prevAuditsProps.initialAudits !== initialAudits ||
    prevAuditsProps.initialAuditsTotal !== initialAuditsTotal
  ) {
    setPrevAuditsProps({ initialAudits, initialAuditsTotal });
    setAudits(initialAudits);
    setAuditsTotal(initialAuditsTotal);
    setAuditsExhausted(false);
    auditsPageRef.current = 1;
  }

  const loadMoreLogs = useCallback(async () => {
    if (logsLoadingRef.current || !logsHasMore) {
      return;
    }

    logsLoadingRef.current = true;
    setLogsLoading(true);
    try {
      const nextPage = Math.max(logsPageRef.current + 1, Math.floor(logs.length / TABLE_PAGE_SIZE) + 1);
      const result = await getOperationLogsPageAction(nextPage);
      setLogsTotal(result.total);
      if (result.items.length === 0) {
        setLogsExhausted(true);
        return;
      }
      logsPageRef.current = nextPage;
      setLogs((previous) => appendUniqueById(previous, result.items));
    } catch {
      // keep existing items on transient failure
    } finally {
      logsLoadingRef.current = false;
      setLogsLoading(false);
    }
  }, [logs.length, logsHasMore]);

  const loadMoreAudits = useCallback(async () => {
    if (auditsLoadingRef.current || !auditsHasMore) {
      return;
    }

    auditsLoadingRef.current = true;
    setAuditsLoading(true);
    try {
      const nextPage = Math.max(
        auditsPageRef.current + 1,
        Math.floor(audits.length / TABLE_PAGE_SIZE) + 1,
      );
      const result = await getAuditEventsPageAction(nextPage);
      setAuditsTotal(result.total);
      if (result.items.length === 0) {
        setAuditsExhausted(true);
        return;
      }
      auditsPageRef.current = nextPage;
      setAudits((previous) => appendUniqueById(previous, result.items));
    } catch {
      // keep existing items on transient failure
    } finally {
      auditsLoadingRef.current = false;
      setAuditsLoading(false);
    }
  }, [audits.length, auditsHasMore]);

  return (
    <>
      <section className="space-y-3">
        <h3 className="text-lg font-medium">{t("logsTitle")}</h3>
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50">
              <tr>
                <th className="px-3 py-2 text-center align-middle">{t("time")}</th>
                <th className="px-3 py-2 text-center align-middle">{t("type")}</th>
                <th className="px-3 py-2 text-center align-middle">{t("status")}</th>
                <th className="px-3 py-2 text-center align-middle">{t("message")}</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((item) => (
                <tr key={item.id} className="border-t">
                  <td className="px-3 py-2" suppressHydrationWarning>
                    {formatTime(item.createdAt)}
                  </td>
                  <td className="px-3 py-2">
                    {to(`types.${operationTypeToKey(item.type)}` as never)}
                  </td>
                  <td className="px-3 py-2">
                    <Badge
                      variant={
                        item.status === "SUCCESS"
                          ? "matched"
                          : item.status === "FAILED"
                            ? "destructive"
                            : "secondary"
                      }
                    >
                      {to(`status.${item.status}` as never)}
                    </Badge>
                  </td>
                  <td className="px-3 py-2">
                    {resolveOperationText(
                      translateOperation,
                      parseOperationMetadata(item.metadata)?.messageI18n ??
                        (item.message ? { key: item.message } : undefined),
                      item.message,
                    ) ?? tc("dash")}
                  </td>
                </tr>
              ))}
              <InfiniteScrollSentinel
                colSpan={4}
                hasMore={logsHasMore}
                loading={logsLoading}
                onLoadMore={loadMoreLogs}
                loadingLabel={t("loadingMore")}
                scrollLabel={t("scrollForMore")}
              />
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="text-lg font-medium">{t("auditTitle")}</h3>
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50">
              <tr>
                <th className="px-3 py-2 text-center align-middle">{t("time")}</th>
                <th className="px-3 py-2 text-center align-middle">{t("action")}</th>
                <th className="px-3 py-2 text-center align-middle">{t("user")}</th>
                <th className="px-3 py-2 text-center align-middle">{t("entity")}</th>
              </tr>
            </thead>
            <tbody>
              {audits.map((item) => (
                <tr key={item.id} className="border-t">
                  <td className="px-3 py-2" suppressHydrationWarning>
                    {formatTime(item.createdAt)}
                  </td>
                  <td className="px-3 py-2">{item.action}</td>
                  <td className="px-3 py-2">{item.user?.email ?? tc("dash")}</td>
                  <td className="px-3 py-2">
                    {item.entityType ?? tc("dash")} {item.entityId ? `(${item.entityId})` : ""}
                  </td>
                </tr>
              ))}
              <InfiniteScrollSentinel
                colSpan={4}
                hasMore={auditsHasMore}
                loading={auditsLoading}
                onLoadMore={loadMoreAudits}
                loadingLabel={t("loadingMore")}
                scrollLabel={t("scrollForMore")}
              />
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
