"use client";

import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import {
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";

import { Input } from "@/components/ui/input";
import { RulesColumnHeaderFilter } from "@/components/rules/rules-column-header-filter";
import { SortableRuleRow } from "@/components/rules/rules-sortable-row";
import { cn } from "@/lib/utils";
import {
  collectDistinctGroups,
  collectDistinctNames,
  filterRowsByColumnHeaders,
} from "@/lib/rules/column-filters";
import { getRulesTableColumnClass } from "@/lib/rules/table-column-layout";
import type { RuleCore, UnifiedRuleRow } from "@/types/rule";
import { findOverlappingRowIds, type OverlapCandidateRow } from "@/lib/ufw/address-overlap";
import { syncIpv6FlagWithAddresses } from "@/lib/ufw/commands";
import { getRuleTableOptionsAction } from "@/server/actions/rules";
import { useInfiniteScroll } from "@/lib/hooks/use-infinite-scroll";

const EMPTY_STRINGS: string[] = [];

type RulesTableMeta = {
  interfaceOptions: string[];
};

const tableFontClass = "text-[10px] leading-tight";

const tableInputClassName = `${tableFontClass} h-6 min-h-6 px-1.5 py-0`;

const selectClassName =
  `flex h-6 min-h-6 w-full min-w-0 rounded-md border border-input bg-transparent px-1 py-0 ${tableFontClass} ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`;

function getRuleRowClassName(row: UnifiedRuleRow, overlappingIds: Set<string>): string {
  if (row.isPendingSave) {
    return "";
  }

  if (overlappingIds.has(row.clientRowId)) {
    return "bg-violet-300 hover:bg-violet-300/90";
  }

  switch (row.originState) {
    case "REMOTE_ONLY":
      return "bg-yellow-300 hover:bg-yellow-300/90";
    case "MATCHED":
      return "bg-green-300 hover:bg-green-300/90";
    case "LOCAL_ONLY":
    case "DRAFT_ONLY":
      return "bg-red-300 hover:bg-red-300/90";
    case "CONFLICT":
      return "bg-orange-100 hover:bg-orange-100/90";
    default:
      return "";
  }
}

type RulesTableProps = {
  serverId: string;
  rows: UnifiedRuleRow[];
  onChange: (rows: UnifiedRuleRow[]) => void;
  readOnly?: boolean;
  initialInterfaceOptions?: string[];
  optionsRefreshKey?: number;
  total?: number;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void | Promise<void>;
};

function updateRow(
  rows: UnifiedRuleRow[],
  clientRowId: string,
  updater: (row: UnifiedRuleRow) => UnifiedRuleRow,
): UnifiedRuleRow[] {
  return rows.map((item) => (item.clientRowId === clientRowId ? updater(item) : item));
}

function updateCore(
  rows: UnifiedRuleRow[],
  clientRowId: string,
  patch: Partial<RuleCore>,
): UnifiedRuleRow[] {
  return updateRow(rows, clientRowId, (item) => ({
    ...item,
    fingerprint: "",
    core: syncIpv6FlagWithAddresses({ ...item.core, ...patch }),
  }));
}

function updateUi(
  rows: UnifiedRuleRow[],
  clientRowId: string,
  patch: Partial<UnifiedRuleRow["ui"]>,
): UnifiedRuleRow[] {
  return updateRow(rows, clientRowId, (item) => ({
    ...item,
    ui: { ...item.ui, ...patch },
  }));
}

function emptyToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function reorderRows(
  rows: UnifiedRuleRow[],
  activeId: string,
  overId: string,
): UnifiedRuleRow[] {
  const oldIndex = rows.findIndex((row) => row.clientRowId === activeId);
  const newIndex = rows.findIndex((row) => row.clientRowId === overId);
  if (oldIndex === -1 || newIndex === -1 || oldIndex === newIndex) {
    return rows;
  }

  return arrayMove(rows, oldIndex, newIndex).map((row, index) => ({
    ...row,
    sortOrder: index,
  }));
}

function deleteRow(rows: UnifiedRuleRow[], clientRowId: string): UnifiedRuleRow[] {
  return rows
    .filter((row) => row.clientRowId !== clientRowId)
    .map((row, index) => ({
      ...row,
      sortOrder: index,
    }));
}

export function RulesTable({
  serverId,
  rows,
  onChange,
  readOnly = false,
  initialInterfaceOptions = EMPTY_STRINGS,
  optionsRefreshKey = 0,
  total,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
}: RulesTableProps) {
  const t = useTranslations("rules.table");
  const [globalFilter, setGlobalFilter] = useState("");
  const [groupHeaderFilter, setGroupHeaderFilter] = useState("");
  const [nameHeaderFilter, setNameHeaderFilter] = useState("");
  const [groups, setGroups] = useState<string[]>([]);
  const [names, setNames] = useState<string[]>([]);
  const [interfaces, setInterfaces] = useState<string[]>(initialInterfaceOptions);

  const rowsRef = useRef(rows);
  const onChangeRef = useRef(onChange);

  useLayoutEffect(() => {
    rowsRef.current = rows;
    onChangeRef.current = onChange;
  }, [rows, onChange]);

  const hasFilters =
    globalFilter.length > 0 ||
    groupHeaderFilter.trim().length > 0 ||
    nameHeaderFilter.trim().length > 0;
  const dragDisabled = readOnly || hasMore || hasFilters;
  const showDragHandle = !readOnly;

  const overlapKey = useMemo(
    () =>
      rows
        .map(
          (row) =>
            `${row.clientRowId}\t${row.isDeleted ? 1 : 0}\t${row.core.direction ?? "IN"}\t${row.core.ipv6 ? 1 : 0}\t${row.core.fromAddress ?? ""}\t${row.core.toAddress ?? ""}`,
        )
        .join("\n"),
    [rows],
  );

  const overlappingIds = useMemo(() => {
    if (!overlapKey) {
      return new Set<string>();
    }
    const candidates: OverlapCandidateRow[] = overlapKey.split("\n").map((line) => {
      const [clientRowId, isDeleted, direction, ipv6, fromAddress, toAddress] = line.split("\t");
      return {
        clientRowId: clientRowId ?? "",
        isDeleted: isDeleted === "1",
        core: {
          direction: (direction || "IN") as RuleCore["direction"],
          ipv6: ipv6 === "1",
          fromAddress: fromAddress || null,
          toAddress: toAddress || null,
        },
      };
    });
    return findOverlappingRowIds(candidates);
  }, [overlapKey]);

  const groupFilterOptions = useMemo(
    () => collectDistinctGroups(rows, nameHeaderFilter),
    [nameHeaderFilter, rows],
  );

  const nameFilterOptions = useMemo(
    () => collectDistinctNames(rows, groupHeaderFilter),
    [groupHeaderFilter, rows],
  );

  const groupSuggestions = useMemo(() => {
    const options = new Set(groups);
    for (const value of collectDistinctGroups(rows, "")) {
      options.add(value);
    }
    return [...options].sort((a, b) => a.localeCompare(b));
  }, [groups, rows]);

  const nameSuggestions = useMemo(() => {
    const options = new Set(names);
    for (const value of collectDistinctNames(rows, "")) {
      options.add(value);
    }
    return [...options].sort((a, b) => a.localeCompare(b));
  }, [names, rows]);

  const columnFilteredRows = useMemo(
    () => filterRowsByColumnHeaders(rows, groupHeaderFilter, nameHeaderFilter),
    [groupHeaderFilter, nameHeaderFilter, rows],
  );

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function handleDragEnd(event: DragEndEvent) {
    if (dragDisabled) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    onChange(reorderRows(rows, String(active.id), String(over.id)));
  }

  useEffect(() => {
    let cancelled = false;
    async function loadOptions() {
      try {
        const result = await getRuleTableOptionsAction(serverId, {
          includeInterfaces: optionsRefreshKey > 0,
        });
        if (cancelled) return;
        setGroups(result.groups);
        setNames(result.names);
        if (result.interfaces) {
          setInterfaces(result.interfaces);
        }
      } catch {
        // ignore transient option fetch errors
      }
    }
    void loadOptions();
    return () => {
      cancelled = true;
    };
  }, [serverId, optionsRefreshKey]);

  const interfaceOptionsKey = useMemo(() => {
    const options = new Set([...initialInterfaceOptions, ...interfaces]);
    for (const row of rows) {
      if (row.core.interface) {
        options.add(row.core.interface);
      }
    }
    return [...options].sort((a, b) => a.localeCompare(b)).join("\0");
  }, [initialInterfaceOptions, interfaces, rows]);

  const interfaceOptions = useMemo(
    () => (interfaceOptionsKey ? interfaceOptionsKey.split("\0") : EMPTY_STRINGS),
    [interfaceOptionsKey],
  );

  const columns = useMemo<ColumnDef<UnifiedRuleRow>[]>(
    () => [
      {
        id: "ufwNumber",
        header: "#",
        cell: ({ row }) =>
          row.original.ufwRuleNumber != null ? row.original.ufwRuleNumber : t("emDash"),
      },
      {
        id: "group",
        accessorFn: (row) => row.ui.group || t("ungrouped"),
        header: () => null,
        cell: ({ row }) =>
          readOnly ? (
            row.original.ui.group || t("emDash")
          ) : (
            <>
              <Input
                className={tableInputClassName}
                list={`groups-${serverId}`}
                value={row.original.ui.group ?? ""}
                onChange={(e) =>
                  onChangeRef.current(
                    updateUi(rowsRef.current, row.original.clientRowId, { group: e.target.value }),
                  )
                }
              />
            </>
          ),
      },
      {
        id: "name",
        accessorFn: (row) => row.ui.name ?? "",
        header: () => null,
        cell: ({ row }) =>
          readOnly ? (
            row.original.ui.name || t("emDash")
          ) : (
            <>
              <Input
                className={tableInputClassName}
                list={`names-${serverId}`}
                value={row.original.ui.name ?? ""}
                onChange={(e) =>
                  onChangeRef.current(
                    updateUi(rowsRef.current, row.original.clientRowId, { name: e.target.value }),
                  )
                }
              />
            </>
          ),
      },
      {
        id: "action",
        header: t("colAction"),
        cell: ({ row }) =>
          readOnly ? (
            row.original.core.action
          ) : (
            <select
              className={selectClassName}
              value={row.original.core.action}
              onChange={(e) =>
                onChangeRef.current(
                  updateCore(rowsRef.current, row.original.clientRowId, {
                    action: e.target.value as RuleCore["action"],
                  }),
                )
              }
            >
              <option value="ALLOW">ALLOW</option>
              <option value="DENY">DENY</option>
              <option value="REJECT">REJECT</option>
              <option value="LIMIT">LIMIT</option>
            </select>
          ),
      },
      {
        id: "direction",
        header: t("colDirection"),
        cell: ({ row }) =>
          readOnly ? (
            row.original.core.direction ?? "IN"
          ) : (
            <select
              className={selectClassName}
              value={row.original.core.direction ?? "IN"}
              onChange={(e) =>
                onChangeRef.current(
                  updateCore(rowsRef.current, row.original.clientRowId, {
                    direction: e.target.value as RuleCore["direction"],
                  }),
                )
              }
            >
              <option value="IN">IN</option>
              <option value="OUT">OUT</option>
              <option value="ROUTE">ROUTE</option>
            </select>
          ),
      },
      {
        id: "interface",
        header: t("colInterface"),
        cell: ({ row, table }) => {
          const availableInterfaces =
            (table.options.meta as RulesTableMeta | undefined)?.interfaceOptions ?? EMPTY_STRINGS;
          return readOnly ? (
            row.original.core.interface || t("emDash")
          ) : (
            <select
              className={selectClassName}
              value={row.original.core.interface ?? ""}
              onChange={(e) =>
                onChangeRef.current(
                  updateCore(rowsRef.current, row.original.clientRowId, {
                    interface: emptyToNull(e.target.value),
                  }),
                )
              }
            >
              <option value="">{t("emDash")}</option>
              {availableInterfaces.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          );
        },
      },
      {
        id: "fromAddress",
        header: t("colFrom"),
        cell: ({ row }) =>
          readOnly ? (
            row.original.core.fromAddress ?? t("anyAddress")
          ) : (
            <Input
              className={tableInputClassName}
              value={row.original.core.fromAddress ?? ""}
              placeholder={t("anyAddress")}
              onChange={(e) =>
                onChangeRef.current(
                  updateCore(rowsRef.current, row.original.clientRowId, {
                    fromAddress: emptyToNull(e.target.value),
                  }),
                )
              }
              onBlur={(e) => {
                if (!e.target.value.trim()) {
                  onChangeRef.current(
                    updateCore(rowsRef.current, row.original.clientRowId, {
                      fromAddress: "any",
                    }),
                  );
                }
              }}
            />
          ),
      },
      {
        id: "fromPort",
        header: t("colFromPort"),
        cell: ({ row }) =>
          readOnly ? (
            row.original.core.fromPort || t("emDash")
          ) : (
            <Input
              className={tableInputClassName}
              value={row.original.core.fromPort ?? ""}
              onChange={(e) =>
                onChangeRef.current(
                  updateCore(rowsRef.current, row.original.clientRowId, {
                    fromPort: emptyToNull(e.target.value),
                  }),
                )
              }
            />
          ),
      },
      {
        id: "toAddress",
        header: t("colTo"),
        cell: ({ row }) =>
          readOnly ? (
            row.original.core.toAddress ?? t("anyAddress")
          ) : (
            <Input
              className={tableInputClassName}
              value={row.original.core.toAddress ?? ""}
              placeholder={t("anyAddress")}
              onChange={(e) =>
                onChangeRef.current(
                  updateCore(rowsRef.current, row.original.clientRowId, {
                    toAddress: emptyToNull(e.target.value),
                  }),
                )
              }
              onBlur={(e) => {
                if (!e.target.value.trim()) {
                  onChangeRef.current(
                    updateCore(rowsRef.current, row.original.clientRowId, {
                      toAddress: "any",
                    }),
                  );
                }
              }}
            />
          ),
      },
      {
        id: "toPort",
        header: t("colToPort"),
        cell: ({ row }) =>
          readOnly ? (
            row.original.core.toPort || t("emDash")
          ) : (
            <Input
              className={tableInputClassName}
              value={row.original.core.toPort ?? ""}
              onChange={(e) =>
                onChangeRef.current(
                  updateCore(rowsRef.current, row.original.clientRowId, {
                    toPort: emptyToNull(e.target.value),
                  }),
                )
              }
            />
          ),
      },
      {
        id: "protocol",
        header: t("colProtocol"),
        cell: ({ row }) =>
          readOnly ? (
            row.original.core.protocol ?? t("emDash")
          ) : (
            <select
              className={selectClassName}
              value={row.original.core.protocol ?? ""}
              onChange={(e) =>
                onChangeRef.current(
                  updateCore(rowsRef.current, row.original.clientRowId, {
                    protocol: emptyToNull(e.target.value) as RuleCore["protocol"],
                  }),
                )
              }
            >
              <option value="">{t("emDash")}</option>
              <option value="TCP">TCP</option>
              <option value="UDP">UDP</option>
              <option value="ICMP">ICMP</option>
              <option value="ANY">ANY</option>
            </select>
          ),
      },
      {
        id: "logMode",
        header: t("colLog"),
        cell: ({ row }) =>
          readOnly ? (
            row.original.core.logMode
          ) : (
            <select
              className={selectClassName}
              value={row.original.core.logMode}
              onChange={(e) =>
                onChangeRef.current(
                  updateCore(rowsRef.current, row.original.clientRowId, {
                    logMode: e.target.value as RuleCore["logMode"],
                  }),
                )
              }
            >
              <option value="NONE">NONE</option>
              <option value="LOG">LOG</option>
              <option value="LOG_ALL">LOG_ALL</option>
            </select>
          ),
      },
      {
        id: "ipv6",
        header: t("colIpv6"),
        cell: ({ row }) =>
          readOnly ? (
            row.original.core.ipv6 ? t("yes") : t("no")
          ) : (
            <select
              className={selectClassName}
              value={row.original.core.ipv6 ? "true" : "false"}
              onChange={(e) =>
                onChangeRef.current(
                  updateCore(rowsRef.current, row.original.clientRowId, {
                    ipv6: e.target.value === "true",
                  }),
                )
              }
            >
              <option value="false">{t("no")}</option>
              <option value="true">{t("yes")}</option>
            </select>
          ),
      },
      {
        id: "delete",
        header: "",
        cell: ({ row }) =>
          readOnly ? null : (
            <button
              type="button"
              className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              aria-label={t("deleteRule")}
              onClick={() =>
                onChangeRef.current(deleteRow(rowsRef.current, row.original.clientRowId))
              }
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          ),
      },
    ],
    [readOnly, serverId, t],
  );

  const tableMeta = useMemo<RulesTableMeta>(() => ({ interfaceOptions }), [interfaceOptions]);

  const table = useReactTable({
    data: columnFilteredRows,
    columns,
    meta: tableMeta,
    getRowId: (row) => row.clientRowId,
    state: { globalFilter },
    onGlobalFilterChange: setGlobalFilter,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    globalFilterFn: (row, _columnId, filterValue) => {
      const search = String(filterValue).toLowerCase();
      const item = row.original;
      return [
        item.ui.group,
        item.ui.name,
        item.core.action,
        item.core.direction,
        item.core.interface,
        item.core.fromAddress,
        item.core.fromPort,
        item.core.toAddress,
        item.core.toPort,
        item.core.protocol,
        item.core.logMode,
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(search));
    },
  });

  const loadMoreStable = useCallback(async () => {
    if (onLoadMore) {
      await onLoadMore();
    }
  }, [onLoadMore]);

  const sentinelRef = useInfiniteScroll(loadMoreStable, hasMore, loadingMore);
  const columnCount = columns.length + (showDragHandle ? 1 : 0);

  return (
    <div className="space-y-4">
      {!readOnly ? (
        <>
          <datalist id={`groups-${serverId}`}>
            {groupSuggestions.map((value) => (
              <option key={value} value={value} />
            ))}
          </datalist>
          <datalist id={`names-${serverId}`}>
            {nameSuggestions.map((value) => (
              <option key={value} value={value} />
            ))}
          </datalist>
        </>
      ) : null}
      <Input
        placeholder={t("searchPlaceholder")}
        value={globalFilter}
        onChange={(e) => setGlobalFilter(e.target.value)}
        className="w-full"
      />
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-2">
          <span className="h-3 w-8 rounded border bg-green-300" />
          {t("legendMatched")}
        </span>
        <span className="inline-flex items-center gap-2">
          <span className="h-3 w-8 rounded border bg-yellow-300" />
          {t("legendRemoteOnly")}
        </span>
        <span className="inline-flex items-center gap-2">
          <span className="h-3 w-8 rounded border bg-red-300" />
          {t("legendLocalOnly")}
        </span>
        <span className="inline-flex items-center gap-2">
          <span className="h-3 w-8 rounded border bg-violet-300" />
          {t("legendAddressOverlap")}
        </span>
        <span className="inline-flex items-center gap-2">
          <span className="h-3 w-8 rounded border bg-orange-100" />
          {t("legendConflict")}
        </span>
        {showDragHandle && dragDisabled ? (
          <span className="text-muted-foreground/80">
            {hasMore ? t("loadAllToReorder") : t("clearFiltersToReorder")}
          </span>
        ) : null}
        {total != null && total > rows.length ? (
          <span>{t("loadedCount", { loaded: rows.length, total })}</span>
        ) : null}
      </div>
      <div className="overflow-x-auto rounded-md border">
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragEnd={handleDragEnd}
        >
          <table className={cn("w-full min-w-[1200px]", tableFontClass)}>
            <thead className="bg-muted/50">
              {table.getHeaderGroups().map((headerGroup) => (
                <tr key={headerGroup.id}>
                  {showDragHandle ? (
                    <th
                      className="w-6 px-1 py-1 text-center align-middle font-medium"
                      aria-label={t("orderColumn")}
                    />
                  ) : null}
                  {headerGroup.headers.map((header) => (
                    <th key={header.id} className={cn(
                      "whitespace-nowrap px-2 py-1 text-center align-middle font-medium",
                      getRulesTableColumnClass(header.column.id),
                    )}>
                      {header.column.id === "group" ? (
                        <RulesColumnHeaderFilter
                          label={t("colGroup")}
                          value={groupHeaderFilter}
                          options={groupFilterOptions}
                          onChange={setGroupHeaderFilter}
                          allLabel={t("filterAll")}
                          noMatchesLabel={t("filterNoMatches")}
                          filterAria={t("filterColumn", { label: t("colGroup") })}
                          clearFilterAria={t("filterClear", { label: t("colGroup") })}
                          showOptionsAria={t("filterShowOptions", { label: t("colGroup") })}
                          optionsAria={t("filterOptions", { label: t("colGroup") })}
                        />
                      ) : header.column.id === "name" ? (
                        <RulesColumnHeaderFilter
                          label={t("colName")}
                          value={nameHeaderFilter}
                          options={nameFilterOptions}
                          onChange={setNameHeaderFilter}
                          allLabel={t("filterAll")}
                          noMatchesLabel={t("filterNoMatches")}
                          filterAria={t("filterColumn", { label: t("colName") })}
                          clearFilterAria={t("filterClear", { label: t("colName") })}
                          showOptionsAria={t("filterShowOptions", { label: t("colName") })}
                          optionsAria={t("filterOptions", { label: t("colName") })}
                        />
                      ) : header.isPlaceholder ? null : (
                        flexRender(header.column.columnDef.header, header.getContext())
                      )}
                    </th>
                  ))}
                </tr>
              ))}
            </thead>
            <tbody>
              {table.getRowModel().rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={columns.length + (showDragHandle ? 1 : 0)}
                    className="px-3 py-6 text-center text-muted-foreground"
                  >
                    {t("noRulesFound")}
                  </td>
                </tr>
              ) : readOnly ? (
                table.getRowModel().rows.map((row) => (
                  <tr
                    key={row.id}
                    className={cn("border-t", getRuleRowClassName(row.original, overlappingIds))}
                  >
                    {row.getVisibleCells().map((cell) => (
                      <td
                        key={cell.id}
                        className={cn(
                          "bg-transparent px-2 py-0.5 align-middle",
                          getRulesTableColumnClass(cell.column.id),
                        )}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    ))}
                  </tr>
                ))
              ) : (
                <SortableContext
                  items={table.getRowModel().rows.map((row) => row.original.clientRowId)}
                  strategy={verticalListSortingStrategy}
                >
                  {table.getRowModel().rows.map((row) => (
                    <SortableRuleRow
                      key={row.original.clientRowId}
                      row={row}
                      rowClassName={getRuleRowClassName(row.original, overlappingIds)}
                      dragDisabled={dragDisabled}
                      showHandle={showDragHandle}
                    />
                  ))}
                </SortableContext>
              )}
              {hasMore ? (
                <tr ref={sentinelRef}>
                  <td
                    colSpan={columnCount}
                    className="border-t px-3 py-3 text-center text-muted-foreground"
                  >
                    {loadingMore ? t("loadingMore") : t("scrollForMore")}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </DndContext>
      </div>
    </div>
  );
}
