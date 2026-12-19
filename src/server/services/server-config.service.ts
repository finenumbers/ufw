import type { Prisma } from "@prisma/client";

import { decryptCredential } from "@/lib/crypto";
import { db } from "@/lib/db";
import { clearServerQueue, isServerQueueBusy } from "@/lib/queue/queue-registry";
import {
  buildServersConfigFilename,
  diffServersConfigEntries,
  parseNormalizedServersConfigFile,
  serverConfigKey,
  type IdentityConfigEntry,
  type NormalizedServersConfig,
  type ServersConfigFileV2,
  type ServersConfigImportDiff,
} from "@/lib/servers/config-format";
import { createAuditEvent } from "@/server/services/audit.service";
import { prepareServersForMaintenanceOperation } from "@/server/services/apply-maintenance";
import { upsertIdentityFromConfig } from "@/server/services/identity.service";
import { reconcileAwgRoutes } from "@/server/services/awg.service";
import { upsertServerFromConfig } from "@/server/services/server.service";

type ExistingConfigSnapshotEntry = {
  id: string;
  name: string;
  host: string;
  port: number;
  identityName: string;
  sshHostKeyFingerprint: string | null;
  useAwg: boolean;
  identity: IdentityConfigEntry;
};

async function listExistingIdentitiesSnapshot(): Promise<IdentityConfigEntry[]> {
  const identities = await db.sshIdentity.findMany({
    include: { credential: true },
    orderBy: { name: "asc" },
  });

  return identities.map((identity) => {
    if (!identity.credential) {
      throw new Error(`Identity credentials missing for ${identity.name}`);
    }

    const secrets = decryptCredential({
      encryptedData: identity.credential.encryptedData,
      iv: identity.credential.iv,
      authTag: identity.credential.authTag,
      keyVersion: identity.credential.keyVersion,
    });

    return {
      name: identity.name,
      username: identity.username,
      authMethod: identity.authMethod,
      password: secrets.password,
      privateKey: secrets.privateKey,
      passphrase: secrets.passphrase,
    };
  });
}

async function listExistingConfigSnapshot(): Promise<{
  identities: IdentityConfigEntry[];
  servers: ExistingConfigSnapshotEntry[];
}> {
  const [identities, servers] = await Promise.all([
    listExistingIdentitiesSnapshot(),
    db.server.findMany({
      include: {
        identity: { select: { name: true } },
      },
      orderBy: { name: "asc" },
    }),
  ]);

  const identityByName = new Map(identities.map((identity) => [identity.name, identity]));

  return {
    identities,
    servers: servers.map((server) => {
      const identity = identityByName.get(server.identity.name);
      if (!identity) {
        throw new Error(`Identity credentials missing for ${server.host}`);
      }

      return {
        id: server.id,
        name: server.name,
        host: server.host,
        port: server.port,
        identityName: server.identity.name,
        sshHostKeyFingerprint: server.sshHostKeyFingerprint,
        useAwg: server.useAwg,
        identity,
      };
    }),
  };
}

export async function buildServersConfigExport(
  userId: string,
): Promise<{
  data: ServersConfigFileV2;
  filename: string;
}> {
  const { identities, servers } = await listExistingConfigSnapshot();
  const exportedAt = new Date().toISOString();

  const data: ServersConfigFileV2 = {
    format: "ufw-remote-manager-servers",
    version: 2,
    exportedAt,
    identities: identities.map((identity) => ({
      name: identity.name,
      username: identity.username,
      authMethod: identity.authMethod,
      ...(identity.password ? { password: identity.password } : {}),
      ...(identity.privateKey ? { privateKey: identity.privateKey } : {}),
      ...(identity.passphrase ? { passphrase: identity.passphrase } : {}),
    })),
    servers: servers.map((server) => ({
      name: server.name,
      host: server.host,
      port: server.port,
      identityName: server.identityName,
      sshHostKeyFingerprint: server.sshHostKeyFingerprint,
      ...(server.useAwg ? { useAwg: true } : {}),
    })),
  };

  await createAuditEvent({
    userId,
    action: "CONFIG_EXPORT",
    entityType: "config",
    entityId: "servers-config",
    metadata: {
      identityCount: data.identities.length,
      serverCount: data.servers.length,
    },
  });

  return {
    data,
    filename: buildServersConfigFilename(new Date(exportedAt)),
  };
}

export async function diffServersConfigImport(content: string): Promise<ServersConfigImportDiff> {
  const parsed = parseNormalizedServersConfigFile(content);
  const { servers: existing } = await listExistingConfigSnapshot();
  return diffServersConfigEntries(parsed, existing);
}

async function assertNoActiveServerOperations(serverIds: string[]): Promise<void> {
  if (serverIds.length === 0) {
    return;
  }

  await prepareServersForMaintenanceOperation();

  const [activeOperation, activeApply, activePortScan] = await Promise.all([
    db.operationLog.findFirst({
      where: {
        serverId: { in: serverIds },
        status: { in: ["PENDING", "RUNNING"] },
      },
      select: { id: true },
    }),
    db.applySession.findFirst({
      where: {
        serverId: { in: serverIds },
        status: { in: ["PENDING", "RUNNING"] },
      },
      select: { id: true },
    }),
    db.portScan.findFirst({
      where: {
        serverId: { in: serverIds },
        status: { in: ["PENDING", "RUNNING"] },
      },
      select: { id: true },
    }),
  ]);

  if (
    activeOperation ||
    activeApply ||
    activePortScan ||
    serverIds.some((serverId) => isServerQueueBusy(serverId))
  ) {
    throw new Error("Cannot import configuration while a server operation is running");
  }
}

async function applyNormalizedConfigInTransaction(
  tx: Prisma.TransactionClient,
  parsed: NormalizedServersConfig,
  userId: string,
): Promise<void> {
  const identityIdByName = new Map<string, string>();

  for (const identity of parsed.identities) {
    const saved = await upsertIdentityFromConfig(identity, userId, {
      tx,
      skipAudit: true,
    });
    identityIdByName.set(saved.name, saved.id);
  }

  for (const entry of parsed.servers) {
    const identityId = identityIdByName.get(entry.identityName);
    if (!identityId) {
      throw new Error(`Unknown identity referenced by server: ${entry.identityName}`);
    }

    const result = await upsertServerFromConfig(
      {
        name: entry.name,
        host: entry.host,
        port: entry.port,
        identityId,
        sshHostKeyFingerprint: entry.sshHostKeyFingerprint,
        useAwg: entry.useAwg,
      },
      userId,
      { tx, skipAudit: true },
    );

    if (!result.success) {
      throw new Error(result.error);
    }
  }
}

async function deleteRemovedServersInTransaction(
  tx: Prisma.TransactionClient,
  parsed: NormalizedServersConfig,
  existingSnapshot: ExistingConfigSnapshotEntry[],
): Promise<string[]> {
  const desiredKeys = new Set(
    parsed.servers.map((entry) =>
      serverConfigKey(entry.host, entry.port, entry.identityName),
    ),
  );

  const deletedServerIds: string[] = [];

  for (const existing of existingSnapshot) {
    const key = serverConfigKey(existing.host, existing.port, existing.identityName);
    if (desiredKeys.has(key)) {
      continue;
    }

    await tx.server.delete({ where: { id: existing.id } });
    deletedServerIds.push(existing.id);
  }

  return deletedServerIds;
}

export async function applyServersConfigImport(
  content: string,
  userId: string,
): Promise<{ diff: ServersConfigImportDiff; deletedServerIds: string[] }> {
  const parsed = parseNormalizedServersConfigFile(content);
  const { servers: existingSnapshot } = await listExistingConfigSnapshot();
  const diff = diffServersConfigEntries(parsed, existingSnapshot);

  await assertNoActiveServerOperations(existingSnapshot.map((server) => server.id));

  const deletedServerIds = await db.$transaction(async (tx) => {
    await applyNormalizedConfigInTransaction(tx, parsed, userId);
    return deleteRemovedServersInTransaction(tx, parsed, existingSnapshot);
  });

  for (const serverId of deletedServerIds) {
    clearServerQueue(serverId);
  }

  await reconcileAwgRoutes().catch(() => undefined);

  await createAuditEvent({
    userId,
    action: "SERVER_UPDATED",
    entityType: "server",
    entityId: "config-import",
    metadata: {
      created: diff.toCreate.length,
      updated: diff.toUpdate.length,
      deleted: diff.toDelete.length,
    },
  });

  return { diff, deletedServerIds };
}
