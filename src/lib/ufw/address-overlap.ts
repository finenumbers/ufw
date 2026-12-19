import { ANYWHERE, normalizeAddress } from "@/lib/ufw/types";
import { parseIpv6ToBigInt, parseStrictIpv4ToInt } from "@/lib/validations/ssh-host";
import type { UnifiedRuleRow } from "@/types/rule";

const BIGINT_ZERO = BigInt(0);
const BIGINT_ONE = BigInt(1);
const IPV4_MAX = BigInt(0xffffffff);
const IPV6_MAX = (BIGINT_ONE << BigInt(128)) - BIGINT_ONE;

type BigIntRange = {
  start: bigint;
  end: bigint;
};

type IndexedInterval = BigIntRange & {
  rowId: string;
};

function parseIpv4Range(address: string): BigIntRange | null {
  const parts = address.trim().split("/");
  if (parts.length > 2) {
    return null;
  }
  const [networkRaw, prefixRaw] = parts;
  if (!networkRaw) {
    return null;
  }
  if (prefixRaw !== undefined && !/^(?:0|[1-9]\d?)$/.test(prefixRaw)) {
    return null;
  }
  const prefix = prefixRaw !== undefined ? Number(prefixRaw) : 32;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return null;
  }

  const networkInt = parseStrictIpv4ToInt(networkRaw);
  if (networkInt === null) {
    return null;
  }

  const net = BigInt(networkInt);
  if (prefix === 32) {
    return { start: net, end: net };
  }
  if (prefix === 0) {
    return { start: BIGINT_ZERO, end: IPV4_MAX };
  }

  const hostBits = BigInt(32 - prefix);
  const hostMask = (BIGINT_ONE << hostBits) - BIGINT_ONE;
  const start = net & (IPV4_MAX ^ hostMask);
  const end = start | hostMask;
  return { start, end };
}

function parseIpv6Range(address: string): BigIntRange | null {
  const parts = address.trim().split("/");
  if (parts.length > 2) {
    return null;
  }
  const [networkRaw, prefixRaw] = parts;
  if (!networkRaw) {
    return null;
  }
  if (prefixRaw !== undefined && !/^(?:0|[1-9]\d{0,2})$/.test(prefixRaw)) {
    return null;
  }
  const prefix = prefixRaw !== undefined ? Number(prefixRaw) : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
    return null;
  }

  const net = parseIpv6ToBigInt(networkRaw);
  if (net === null) {
    return null;
  }

  if (prefix === 128) {
    return { start: net, end: net };
  }
  if (prefix === 0) {
    return { start: BIGINT_ZERO, end: IPV6_MAX };
  }

  const hostBits = BigInt(128 - prefix);
  const hostMask = (BIGINT_ONE << hostBits) - BIGINT_ONE;
  const start = net & (IPV6_MAX ^ hostMask);
  const end = start | hostMask;
  return { start, end };
}

function normalizeComparableAddress(value?: string | null): string | null {
  const normalized = normalizeAddress(value);
  if (!normalized || normalized === ANYWHERE) {
    return null;
  }
  return normalized;
}

function parseRangeForFamily(address: string, ipv6: boolean): BigIntRange | null {
  return ipv6 ? parseIpv6Range(address) : parseIpv4Range(address);
}

function sweepOverlappingIntervals(intervals: IndexedInterval[], overlapping: Set<string>): void {
  if (intervals.length < 2) {
    return;
  }

  intervals.sort((left, right) => {
    if (left.start !== right.start) {
      return left.start < right.start ? -1 : 1;
    }
    if (left.end !== right.end) {
      return left.end < right.end ? -1 : 1;
    }
    return left.rowId.localeCompare(right.rowId);
  });

  let activeMaxEnd = intervals[0]!.end;
  let activeMaxRowId = intervals[0]!.rowId;

  for (let index = 1; index < intervals.length; index += 1) {
    const current = intervals[index]!;
    if (current.start <= activeMaxEnd) {
      overlapping.add(activeMaxRowId);
      overlapping.add(current.rowId);
    }
    if (current.end > activeMaxEnd) {
      activeMaxEnd = current.end;
      activeMaxRowId = current.rowId;
    }
  }
}

export type OverlapCandidateRow = Pick<UnifiedRuleRow, "clientRowId" | "isDeleted"> & {
  core: Pick<UnifiedRuleRow["core"], "direction" | "ipv6" | "fromAddress" | "toAddress">;
};

export function findOverlappingRowIds(rows: readonly OverlapCandidateRow[]): Set<string> {
  const buckets = new Map<string, IndexedInterval[]>();

  const pushInterval = (key: string, rowId: string, range: BigIntRange | null) => {
    if (!range) {
      return;
    }
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push({ start: range.start, end: range.end, rowId });
  };

  for (const row of rows) {
    if (row.isDeleted) {
      continue;
    }

    const direction = row.core.direction ?? "IN";
    const family = row.core.ipv6 ? "v6" : "v4";

    const fromAddress = normalizeComparableAddress(row.core.fromAddress);
    if (fromAddress) {
      pushInterval(
        `${direction}:${family}:from`,
        row.clientRowId,
        parseRangeForFamily(fromAddress, row.core.ipv6),
      );
    }

    const toAddress = normalizeComparableAddress(row.core.toAddress);
    if (toAddress) {
      pushInterval(
        `${direction}:${family}:to`,
        row.clientRowId,
        parseRangeForFamily(toAddress, row.core.ipv6),
      );
    }
  }

  const overlapping = new Set<string>();
  for (const intervals of buckets.values()) {
    sweepOverlappingIntervals(intervals, overlapping);
  }

  return overlapping;
}

export function countOverlappingRows(rows: readonly OverlapCandidateRow[]): number {
  return findOverlappingRowIds(rows).size;
}
