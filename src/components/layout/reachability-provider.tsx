"use client";

import { createContext, useContext, useEffect, useState } from "react";

import { REACHABILITY_STALE_MS } from "@/lib/reachability/schedule";
import type { ReachabilitySnapshot, ServerReachability } from "@/types/reachability";

type ReachabilityView = {
  probe: ReachabilitySnapshot["probe"];
  servers: ReadonlyMap<string, ServerReachability>;
};

const ReachabilityContext = createContext<ReachabilityView>({
  probe: "pending",
  servers: new Map(),
});

function viewsEqual(left: ReachabilityView, right: ReachabilityView): boolean {
  if (left.probe !== right.probe || left.servers.size !== right.servers.size) {
    return false;
  }
  for (const [id, entry] of left.servers) {
    const other = right.servers.get(id);
    if (!other || other.status !== entry.status || other.rttMs !== entry.rttMs) {
      return false;
    }
  }
  return true;
}

export function useServerReachability(serverId: string): ServerReachability | null {
  return useContext(ReachabilityContext).servers.get(serverId) ?? null;
}

export function ReachabilityProvider({ children }: { children: React.ReactNode }) {
  const [view, setView] = useState<ReachabilityView>({ probe: "pending", servers: new Map() });

  useEffect(() => {
    let active = true;
    let unauthorized = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let running = false;

    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const schedule = (delayMs: number) => {
      if (!active || unauthorized || document.visibilityState === "hidden") {
        return;
      }
      clearTimer();
      timer = setTimeout(() => {
        void tick();
      }, delayMs);
    };

    const updateView = (next: ReachabilityView) => {
      setView((previous) => (viewsEqual(previous, next) ? previous : next));
    };

    const tick = async () => {
      if (!active || unauthorized || running || document.visibilityState === "hidden") {
        return;
      }

      running = true;
      try {
        const response = await fetch("/api/servers/reachability", { cache: "no-store" });
        if (!active) {
          return;
        }
        if (response.status === 401) {
          unauthorized = true;
          clearTimer();
          return;
        }
        if (!response.ok) {
          schedule(10_000);
          return;
        }

        const data = (await response.json()) as ReachabilitySnapshot;
        if (!active) {
          return;
        }

        const checkedAt = data.checkedAt ? Date.parse(data.checkedAt) : Number.NaN;
        const stale = !Number.isFinite(checkedAt) || Date.now() - checkedAt > REACHABILITY_STALE_MS;
        if (data.probe === "ready" && !stale) {
          updateView({
            probe: "ready",
            servers: new Map(data.servers.map((server) => [server.id, server])),
          });
        } else if (data.probe === "unavailable") {
          updateView({ probe: "unavailable", servers: new Map() });
        } else {
          updateView({ probe: "pending", servers: new Map() });
        }

        schedule(data.probe === "pending" || data.refreshing ? 2_000 : 10_000);
      } catch {
        schedule(10_000);
      } finally {
        running = false;
      }
    };

    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void tick();
      } else {
        clearTimer();
      }
    };

    document.addEventListener("visibilitychange", onVisible);
    void tick();

    return () => {
      active = false;
      clearTimer();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return <ReachabilityContext.Provider value={view}>{children}</ReachabilityContext.Provider>;
}
