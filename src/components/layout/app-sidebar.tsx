"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";

import { AppVersionFooter } from "@/components/layout/app-version-footer";
import { LanguageSwitcher } from "@/components/layout/language-switcher";
import { useServerBlockCheck } from "@/components/layout/block-check-provider";
import { ServerReachabilityBadge } from "@/components/layout/server-reachability-badge";
import { useServerReachability } from "@/components/layout/reachability-provider";
import { awgStatusTone, emptyAwgStatus } from "@/components/amneziawg/awg-settings";
import type { AwgPublicStatus } from "@/server/services/awg.service";
import { Button } from "@/components/ui/button";
import { signOut } from "@/lib/auth-client";
import { getDocsUrl } from "@/lib/docs-url";
import type { AppLocale } from "@/i18n/config";
import { getServerPath, isServerPathActive } from "@/lib/server-path";
import { cn } from "@/lib/utils";

type ServerItem = {
  id: string;
  name: string;
  host: string;
};

type AppSidebarProps = {
  servers: ServerItem[];
};

function SidebarServerLink({ server, active }: { server: ServerItem; active: boolean }) {
  const reachability = useServerReachability(server.id);
  const unreachable = reachability?.status === "unreachable";
  const tspuBlocked = useServerBlockCheck(server.id) === "blocked";

  return (
    <div
      className={cn(
        "mb-1 flex items-start justify-between gap-2 rounded-md px-3 py-2 text-sm transition-colors hover:bg-zinc-100",
        active && "bg-zinc-200 font-medium text-foreground hover:bg-zinc-200",
        tspuBlocked && "bg-blue-100 text-blue-950 hover:bg-blue-200",
        tspuBlocked && active && "bg-blue-200 font-medium hover:bg-blue-200",
        unreachable && "bg-red-100 text-red-950 hover:bg-red-200",
        unreachable && active && "bg-red-200 font-medium hover:bg-red-200",
      )}
    >
      <Link href={getServerPath(server.host)} className="min-w-0 flex-1">
        <div className="truncate">{server.name}</div>
        <div
          className={cn(
            "truncate text-xs text-muted-foreground",
            tspuBlocked && "text-blue-800",
            unreachable && "text-red-800",
          )}
        >
          {server.host}
        </div>
      </Link>
      <ServerReachabilityBadge serverId={server.id} className="mt-0.5 shrink-0" />
    </div>
  );
}

export function AppSidebar({ servers }: AppSidebarProps) {
  const pathname = usePathname();
  const locale = useLocale() as AppLocale;
  const t = useTranslations();
  const [awg, setAwg] = useState<AwgPublicStatus>(emptyAwgStatus);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void fetch("/api/amneziawg/status")
        .then((response) => (response.ok ? response.json() : null))
        .then((body: AwgPublicStatus | null) => {
          if (!cancelled && body) setAwg(body);
        })
        .catch(() => undefined);
    };
    load();
    const timer = setInterval(load, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const tone = awgStatusTone(awg);

  async function handleLogout() {
    await signOut();
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- intentional full reload to clear client state on sign-out
    window.location.href = "/login";
  }

  return (
    <aside className="fixed left-0 top-0 z-40 flex h-screen w-60 flex-col border-r bg-card">
      <div className="border-b p-4">
        <Link href="/servers" className="inline-block">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/full_black.png"
            alt="fine numbers"
            className="h-10 w-auto"
          />
        </Link>
        <LanguageSwitcher className="mt-3" />
      </div>

      <nav className="flex-1 overflow-y-auto px-2 pt-3">
        {servers.length === 0 ? (
          <p className="px-2 text-sm text-muted-foreground">{t("sidebar.noServers")}</p>
        ) : (
          servers.map((server) => (
            <SidebarServerLink
              key={server.id}
              server={server}
              active={isServerPathActive(pathname, server.host)}
            />
          ))
        )}
      </nav>

      <div className="space-y-2 border-t p-4">
        <Button asChild variant="ghost" className="w-full justify-start">
          <Link href="/operations">{t("sidebar.operationsHistory")}</Link>
        </Button>
        <Button asChild variant="ghost" className="w-full justify-start">
          <Link href="/amneziawg" className="flex items-center gap-2">
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                tone === "ok" && "bg-emerald-500",
                tone === "warn" && "bg-amber-500",
                tone === "bad" && "bg-red-500",
                tone === "idle" && "bg-zinc-400",
              )}
            />
            {t("sidebar.amneziawg")}
          </Link>
        </Button>
        <Button asChild variant="ghost" className="w-full justify-start">
          <Link href="/identities">{t("sidebar.identities")}</Link>
        </Button>
        <Button variant="outline" className="w-full" onClick={handleLogout}>
          {t("sidebar.logout")}
        </Button>
        <AppVersionFooter
          docsHref={getDocsUrl(locale)}
          docsLabel={t("footer.documentation")}
        />
      </div>
    </aside>
  );
}
