import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { ServerDetailView } from "@/components/servers/server-detail-view";
import { isPortScanEnabled } from "@/lib/port-scan/config";
import { serverNeedsInitialSync } from "@/lib/servers/needs-sync";
import { getServerPath } from "@/lib/server-path";
import { requireSession } from "@/lib/session";
import { getRulesViewPageAction } from "@/server/actions/rules";
import { getLatestPortScan } from "@/server/services/port-scan.service";
import { resolveServerForRoute } from "@/server/services/server.service";
import {
  detectionFromSnapshot,
  getLatestSnapshot,
  persistSnapshotInterfaceOptions,
} from "@/server/services/snapshot.service";
import { getServerInventoryStatsMap } from "@/server/services/server-stats.service";
import type { UfwDetectionResult } from "@/types/ufw";

const emptyUfwState: UfwDetectionResult = {
  installed: false,
  active: false,
  read: "missing",
  status: { installed: false, active: false, rawStatus: "" },
  rules: [],
  interfaces: [],
};

type PageProps = {
  params: Promise<{ serverId: string }>;
};

export default async function ServerDetailPage({ params }: PageProps) {
  const session = await requireSession();
  const t = await getTranslations("servers");
  const { serverId } = await params;
  const resolved = await resolveServerForRoute(serverId);

  if (resolved.kind === "redirect") {
    redirect(getServerPath(resolved.serverId));
  }
  if (resolved.kind === "not-found") {
    notFound();
  }

  const server = resolved.server;
  const userId = session.user.id;

  const latestSnapshot = await getLatestSnapshot(server.id);
  const ufwState = latestSnapshot ? detectionFromSnapshot(latestSnapshot) : emptyUfwState;

  const needsSync = serverNeedsInitialSync(Boolean(userId), Boolean(latestSnapshot));

  if (
    ufwState.installed &&
    ufwState.active &&
    latestSnapshot &&
    ufwState.interfaces.length > 0 &&
    !needsSync
  ) {
    await persistSnapshotInterfaceOptions(server.id, ufwState.interfaces, latestSnapshot);
  }

  const portScanEnabled = isPortScanEnabled();

  const [rulesPage, inventoryStats, initialPortScan] = await Promise.all([
    userId
      ? getRulesViewPageAction(server.id, 0)
      : Promise.resolve({ rows: [], total: 0, hasMore: false, nextOffset: 0 }),
    getServerInventoryStatsMap([server.id]),
    portScanEnabled ? getLatestPortScan(server.id) : Promise.resolve(null),
  ]);

  const stats = inventoryStats.get(server.id);
  const rulesAvailable = ufwState.installed && ufwState.active;
  const portFindingCount = stats?.portFindingCount ?? 0;

  return (
    <ServerDetailView
      server={{
        id: server.id,
        name: server.name,
        host: server.host,
        port: server.port,
        username: server.identity.username,
      }}
      editHref={getServerPath(server.id, "/edit")}
      ufwState={ufwState}
      needsSync={needsSync}
      sshHostKeyVerified={server.sshHostKeyVerified}
      portFindingCount={portFindingCount}
      initialPortScan={initialPortScan}
      initialRows={rulesPage.rows}
      initialTotal={rulesPage.total}
      initialHasMore={rulesPage.hasMore}
      initialNextOffset={rulesPage.nextOffset}
      rulesAvailable={rulesAvailable}
      rulesUnavailableMessage={t("rulesUnavailable")}
      portScanEnabled={portScanEnabled}
    />
  );
}
