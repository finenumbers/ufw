import { canonicalIpv4 } from "@/lib/awg/policy";

type AwgScanLeaseEntry = {
  id: string;
  serverId: string;
  hostKey: string;
  ip: string;
  controller: AbortController;
};

const globalForAwgScanLeases = globalThis as unknown as {
  __ufwAwgScanLeases?: Map<string, AwgScanLeaseEntry>;
};

function registry(): Map<string, AwgScanLeaseEntry> {
  if (!globalForAwgScanLeases.__ufwAwgScanLeases) {
    globalForAwgScanLeases.__ufwAwgScanLeases = new Map();
  }
  return globalForAwgScanLeases.__ufwAwgScanLeases;
}

export type AwgScanLeaseHandle = {
  signal: AbortSignal;
  release: () => void;
};

/**
 * Registers an active AWG port scan lease without holding awgGate.shared() for the entire scan.
 * Must be called while awgGate.shared() is held right after ensuring the /32 route, so any
 * subsequent awgGate.exclusive() tunnel teardown or route removal is guaranteed to observe it.
 */
export function registerAwgScanLease(params: {
  id: string;
  serverId: string;
  host: string;
  ip: string;
}): AwgScanLeaseHandle {
  const canonical = canonicalIpv4(params.ip);
  if (!canonical) {
    throw new Error("AmneziaWG destinations must be IPv4");
  }
  const controller = new AbortController();
  const entry: AwgScanLeaseEntry = {
    id: params.id,
    serverId: params.serverId,
    hostKey: params.host.trim().toLowerCase(),
    ip: canonical,
    controller,
  };
  const map = registry();
  map.set(params.id, entry);

  return {
    signal: controller.signal,
    release: () => {
      if (map.get(params.id) === entry) {
        map.delete(params.id);
      }
    },
  };
}

export function abortAllAwgScanLeases(reason: string): number {
  const map = registry();
  let aborted = 0;
  for (const entry of [...map.values()]) {
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(reason);
      aborted += 1;
    }
    map.delete(entry.id);
  }
  return aborted;
}

export function abortAwgScanLeasesForIp(ip: string, reason: string): number {
  const canonical = canonicalIpv4(ip);
  if (!canonical) return 0;
  const map = registry();
  let aborted = 0;
  for (const entry of [...map.values()]) {
    if (entry.ip === canonical) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(reason);
        aborted += 1;
      }
      map.delete(entry.id);
    }
  }
  return aborted;
}

export function abortAwgScanLeasesForHost(host: string, reason: string): number {
  const key = host.trim().toLowerCase();
  if (!key) return 0;
  const map = registry();
  let aborted = 0;
  for (const entry of [...map.values()]) {
    if (entry.hostKey === key) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(reason);
        aborted += 1;
      }
      map.delete(entry.id);
    }
  }
  return aborted;
}

/** Returns IPs of active AWG scans whose host is still in `activeHosts` (case-insensitive). */
export function getActiveAwgScanIpsForHosts(activeHosts: readonly string[]): Set<string> {
  const hostSet = new Set(activeHosts.map((host) => host.trim().toLowerCase()));
  const ips = new Set<string>();
  for (const entry of registry().values()) {
    if (!entry.controller.signal.aborted && hostSet.has(entry.hostKey)) {
      ips.add(entry.ip);
    }
  }
  return ips;
}

/** Aborts any active AWG scan leases whose host is no longer in `activeHosts` or whose IP is not in `retainedIps`. */
export function abortRemovedAwgScanLeases(
  activeHosts: readonly string[],
  retainedIps: ReadonlySet<string>,
  reason: string,
): number {
  const hostSet = new Set(activeHosts.map((host) => host.trim().toLowerCase()));
  const map = registry();
  let aborted = 0;
  for (const entry of [...map.values()]) {
    if (!hostSet.has(entry.hostKey) || !retainedIps.has(entry.ip)) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(reason);
        aborted += 1;
      }
      map.delete(entry.id);
    }
  }
  return aborted;
}
