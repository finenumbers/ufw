import { decryptUtf8, encryptUtf8 } from "@/lib/crypto";
import { db } from "@/lib/db";
import { awgGate } from "@/lib/awg/gate";
import { parseAmneziaWgConf, type SanitizedAwgConfig } from "@/lib/awg/parse-conf";
import { AwgPolicyError, canonicalIpv4 } from "@/lib/awg/policy";
import {
  normalizeRouteRecords,
  parseKernelRoutes,
  planReconcile,
} from "@/lib/awg/route-plan";
import {
  abortAllAwgScanLeases,
  abortRemovedAwgScanLeases,
  getActiveAwgScanIpsForHosts,
} from "@/lib/awg/scan-leases";
import { createChildLogger } from "@/lib/logger";
import { createAuditEvent } from "@/server/services/audit.service";
import {
  awgHelperRequest,
  AwgHelperError,
  type AwgHelperApply,
  type AwgHelperStatus,
} from "@/server/services/awg-helper-client";
import { awgLeaderHeld, ensureAwgLeaderLock } from "@/server/services/awg-lock";
import { resolveAwgIp } from "@/server/services/awg-steer";

const log = createChildLogger("awg");
const CONFIG_ID = "default";

const globalForAwgRestore = globalThis as unknown as {
  __ufwAwgRestorePromise?: Promise<void> | null;
};

export type AwgPublicStatus = {
  configured: boolean;
  enabled: boolean;
  leader: boolean;
  up: boolean;
  handshakeAgeSec: number | null;
  address: string | null;
  endpoint: string | null;
  allowedIps: string | null;
  updatedAt: string | null;
  error: string | null;
};

type StoredSecret = {
  setconf: string;
};

function handshakeAge(latestHandshake: number | null): number | null {
  if (!latestHandshake) {
    return null;
  }
  return Math.max(0, Math.floor(Date.now() / 1000) - latestHandshake);
}

async function requireLeader(): Promise<void> {
  const leader = await ensureAwgLeaderLock();
  if (!leader) {
    throw new Error("AmneziaWG is already running in another instance");
  }
}

function applyPayload(parsed: SanitizedAwgConfig): AwgHelperApply {
  return {
    address: parsed.address,
    mtu: parsed.mtu,
    endpointHost: parsed.endpointHost,
    endpointPort: parsed.endpointPort,
    setconf: parsed.setconf,
  };
}

export async function awgConfigExists(): Promise<boolean> {
  const row = await db.amneziaWgConfig.findUnique({
    where: { id: CONFIG_ID },
    select: { id: true },
  });
  return Boolean(row);
}

export async function getAwgPublicStatus(): Promise<AwgPublicStatus> {
  const row = await db.amneziaWgConfig.findUnique({ where: { id: CONFIG_ID } });
  if (!row) {
    return {
      configured: false,
      enabled: false,
      leader: awgLeaderHeld(),
      up: false,
      handshakeAgeSec: null,
      address: null,
      endpoint: null,
      allowedIps: null,
      updatedAt: null,
      error: null,
    };
  }

  const readHelper = async (): Promise<{
    helper: AwgHelperStatus | null;
    helperError: string | null;
  }> => {
    try {
      return {
        helper: await awgHelperRequest<AwgHelperStatus>({ cmd: "status" }, 3000),
        helperError: null,
      };
    } catch (error) {
      return {
        helper: null,
        helperError: error instanceof Error ? error.message : "AmneziaWG helper failed",
      };
    }
  };
  let { helper, helperError } = await readHelper();

  let leader = awgLeaderHeld();
  if (row.enabled && !leader) {
    try {
      leader = await ensureAwgLeaderLock();
    } catch (error) {
      log.warn(
        { error: error instanceof Error ? error.message : String(error) },
        "AmneziaWG leader lock check failed",
      );
      leader = false;
    }
    if (leader && !helper?.up) {
      try {
        await restoreAwgOnStartup();
      } catch (error) {
        log.warn(
          { error: error instanceof Error ? error.message : String(error) },
          "AmneziaWG restore after taking the lock failed",
        );
      }
      ({ helper, helperError } = await readHelper());
    }
  }

  return {
    configured: true,
    enabled: row.enabled,
    leader,
    up: Boolean(helper?.up),
    handshakeAgeSec: handshakeAge(helper?.latestHandshake ?? null),
    address: row.address,
    endpoint: `${row.endpointHost}:${row.endpointPort}`,
    allowedIps: row.allowedIps,
    updatedAt: row.updatedAt.toISOString(),
    error: helper?.error ?? helperError,
  };
}

export async function saveAwgConfig(raw: string, userId: string): Promise<void> {
  const parsed = parseAmneziaWgConf(raw);
  const encrypted = encryptUtf8(JSON.stringify({ setconf: parsed.setconf } satisfies StoredSecret));

  await awgGate.exclusive(async () => {
    await requireLeader();
    abortAllAwgScanLeases("Port scan aborted because AmneziaWG was reconfigured");
    await db.amneziaWgConfig.upsert({
      where: { id: CONFIG_ID },
      create: {
        id: CONFIG_ID,
        address: parsed.address,
        endpointHost: parsed.endpointHost,
        endpointPort: parsed.endpointPort,
        allowedIps: parsed.allowedIps,
        peerPublicKey: parsed.peerPublicKey,
        mtu: parsed.mtu,
        keepalive: parsed.keepalive,
        enabled: true,
        ...encrypted,
      },
      update: {
        address: parsed.address,
        endpointHost: parsed.endpointHost,
        endpointPort: parsed.endpointPort,
        allowedIps: parsed.allowedIps,
        peerPublicKey: parsed.peerPublicKey,
        mtu: parsed.mtu,
        keepalive: parsed.keepalive,
        enabled: true,
        ...encrypted,
      },
    });
    try {
      await awgHelperRequest({ cmd: "apply", ...applyPayload(parsed) }, 30_000);
      await reconcileAwgRoutesUnlocked();
    } catch (error) {
      await awgHelperRequest({ cmd: "down" }).catch(() => undefined);
      await db.amneziaWgConfig.update({
        where: { id: CONFIG_ID },
        data: { enabled: false },
      });
      throw error;
    }
  });

  await createAuditEvent({
    userId,
    action: "AWG_CONFIG_APPLIED",
    entityType: "amneziawg",
    entityId: CONFIG_ID,
    metadata: { endpoint: `${parsed.endpointHost}:${parsed.endpointPort}` },
  });
}

export async function setAwgEnabled(enabled: boolean, userId: string): Promise<void> {
  await awgGate.exclusive(async () => {
    await requireLeader();
    const row = await db.amneziaWgConfig.findUnique({ where: { id: CONFIG_ID } });
    if (!row) {
      throw new Error("Upload an AmneziaWG config first");
    }
    if (!enabled) {
      abortAllAwgScanLeases("Port scan aborted because AmneziaWG was disconnected");
      await awgHelperRequest({ cmd: "down" });
      await db.amneziaWgConfig.update({ where: { id: CONFIG_ID }, data: { enabled: false } });
      return;
    }

    abortAllAwgScanLeases("Port scan aborted because AmneziaWG was restarted");
    const secret = JSON.parse(
      decryptUtf8({
        encryptedData: row.encryptedData,
        iv: row.iv,
        authTag: row.authTag,
        keyVersion: row.keyVersion,
      }),
    ) as StoredSecret;
    await db.amneziaWgConfig.update({ where: { id: CONFIG_ID }, data: { enabled: true } });
    try {
      await awgHelperRequest(
        {
          cmd: "apply",
          address: row.address,
          mtu: row.mtu,
          endpointHost: row.endpointHost,
          endpointPort: row.endpointPort,
          setconf: secret.setconf,
        },
        30_000,
      );
      await reconcileAwgRoutesUnlocked();
    } catch (error) {
      await awgHelperRequest({ cmd: "down" }).catch(() => undefined);
      await db.amneziaWgConfig.update({ where: { id: CONFIG_ID }, data: { enabled: false } });
      throw error;
    }
  });

  await createAuditEvent({
    userId,
    action: enabled ? "AWG_CONFIG_APPLIED" : "AWG_DISCONNECTED",
    entityType: "amneziawg",
    entityId: CONFIG_ID,
    metadata: { enabled },
  });
}

export async function deleteAwgConfig(userId: string): Promise<void> {
  await awgGate.exclusive(async () => {
    await requireLeader();
    abortAllAwgScanLeases("Port scan aborted because AmneziaWG config was deleted");
    await awgHelperRequest({ cmd: "down" }).catch((error) => {
      if (error instanceof AwgHelperError) {
        return;
      }
      throw error;
    });
    await db.amneziaWgConfig.deleteMany({ where: { id: CONFIG_ID } });
  });

  await createAuditEvent({
    userId,
    action: "AWG_CONFIG_DELETED",
    entityType: "amneziawg",
    entityId: CONFIG_ID,
  });
}

export async function reconcileAwgRoutes(): Promise<void> {
  await awgGate.exclusive(() => reconcileAwgRoutesUnlocked());
}

export async function reconcileAwgRoutesUnlocked(): Promise<void> {
  const row = await db.amneziaWgConfig.findUnique({ where: { id: CONFIG_ID } });
  if (!row?.enabled) {
    return;
  }

  const servers = await db.server.findMany({
    where: { useAwg: true },
    select: { host: true },
  });
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const server of servers) {
    const key = server.host.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    hosts.push(server.host);
  }

  let listed: { up: boolean; kernel: unknown; records: { ip: string; host: string }[] };
  try {
    listed = await awgHelperRequest({ cmd: "routes" }, 8000);
  } catch (error) {
    log.warn(
      { error: error instanceof Error ? error.message : String(error) },
      "Skipped AmneziaWG route sync because the helper did not answer",
    );
    return;
  }
  if (!listed.up) return;

  const resolvedByHost = new Map<string, string | null>();
  const rejectedHosts = new Set<string>();
  for (const host of hosts) {
    try {
      resolvedByHost.set(host.toLowerCase(), canonicalIpv4(await resolveAwgIp(host, row)));
    } catch (error) {
      if (error instanceof AwgPolicyError) {
        rejectedHosts.add(host.toLowerCase());
      }
      log.warn(
        { host, error: error instanceof Error ? error.message : String(error) },
        "Skipped AmneziaWG route",
      );
      resolvedByHost.set(host.toLowerCase(), null);
    }
  }

  const planned = planReconcile({
    hosts,
    records: normalizeRouteRecords(listed.records),
    kernelIps: parseKernelRoutes(listed.kernel),
    resolvedByHost,
    rejectedHosts,
    leasedIps: getActiveAwgScanIpsForHosts(hosts),
  });

  const plannedIps = new Set(planned.records.map((record) => record.ip));
  abortRemovedAwgScanLeases(
    hosts,
    plannedIps,
    "Port scan aborted because AmneziaWG route was removed for this node",
  );

  await awgHelperRequest({ cmd: "sync-routes", routes: planned.records });
}

export async function restoreAwgOnStartup(): Promise<void> {
  if (globalForAwgRestore.__ufwAwgRestorePromise) {
    return globalForAwgRestore.__ufwAwgRestorePromise;
  }

  const runRestore = async () => {
    const initial = await db.amneziaWgConfig.findUnique({ where: { id: CONFIG_ID } });
    if (!initial?.enabled) {
      return;
    }
    const leader = await ensureAwgLeaderLock();
    if (!leader) {
      log.warn("AmneziaWG tunnel left down because another instance holds it");
      return;
    }

    await awgGate.exclusive(async () => {
      const row = await db.amneziaWgConfig.findUnique({ where: { id: CONFIG_ID } });
      if (!row?.enabled) {
        return;
      }
      const status = await awgHelperRequest<AwgHelperStatus>({ cmd: "status" }, 3000).catch(
        () => null,
      );
      if (status?.up) {
        await reconcileAwgRoutesUnlocked();
        return;
      }

      abortAllAwgScanLeases("Port scan aborted because AmneziaWG was restored");
      const secret = JSON.parse(
        decryptUtf8({
          encryptedData: row.encryptedData,
          iv: row.iv,
          authTag: row.authTag,
          keyVersion: row.keyVersion,
        }),
      ) as StoredSecret;

      await awgHelperRequest(
        {
          cmd: "apply",
          address: row.address,
          mtu: row.mtu,
          endpointHost: row.endpointHost,
          endpointPort: row.endpointPort,
          setconf: secret.setconf,
        },
        30_000,
      );
      await reconcileAwgRoutesUnlocked();
    });
  };

  const promise = runRestore().finally(() => {
    if (globalForAwgRestore.__ufwAwgRestorePromise === promise) {
      globalForAwgRestore.__ufwAwgRestorePromise = null;
    }
  });
  globalForAwgRestore.__ufwAwgRestorePromise = promise;
  return promise;
}
