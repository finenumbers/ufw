import { cache } from "react";

import type { AuthMethod, Prisma, Server } from "@prisma/client";
import { Prisma as PrismaClient } from "@prisma/client";
import { awgGate } from "@/lib/awg/gate";
import { db } from "@/lib/db";
import { decodeServerPathSegment } from "@/lib/server-path";
import { sanitizeRemoteOperationError } from "@/lib/errors/sanitize";
import {
  clearServerQueue,
  isServerQueueBusy,
  runForServer,
} from "@/lib/queue/queue-registry";
import type { ServerInput } from "@/lib/validations/server";
import { reconcileAwgRoutes } from "@/server/services/awg.service";
import { steerAwgDestinationUnlocked } from "@/server/services/awg-steer";
import { createAuditEvent } from "@/server/services/audit.service";
import { getServerInventoryStatsMap } from "@/server/services/server-stats.service";
import { resolveIdentitySecrets } from "@/server/services/identity.service";
import { createOperationLog } from "@/server/services/operation-log.service";
import { verifySshConnection } from "@/lib/ssh/verify";

export const SERVER_DUPLICATE_ERROR = "SERVER_DUPLICATE";
const SSH_SAVE_FAILURE =
  "SSH connection failed. Check host, credentials, and network access.";
const AWG_HOST_CONFLICT =
  "Servers with the same host must all use AmneziaWG or all connect directly";

async function awgHostConflict(
  host: string,
  useAwg: boolean,
  exceptId?: string,
): Promise<string | null> {
  const other = await db.server.findFirst({
    where: {
      host: { equals: host, mode: "insensitive" },
      useAwg: { not: useAwg },
      ...(exceptId ? { NOT: { id: exceptId } } : {}),
    },
    select: { id: true },
  });
  return other ? AWG_HOST_CONFLICT : null;
}

async function findServerByConnection(
  host: string,
  port: number,
  identityId: string,
  excludeId?: string,
): Promise<Server | null> {
  return db.server.findFirst({
    where: {
      host: { equals: host, mode: "insensitive" },
      port,
      identityId,
      ...(excludeId ? { NOT: { id: excludeId } } : {}),
    },
  });
}

export const listServers = cache(async () => {
  return db.server.findMany({
    orderBy: { name: "asc" },
    include: {
      identity: {
        select: { id: true, name: true, username: true, authMethod: true },
      },
    },
  });
});

export async function listServersWithInventoryStats() {
  const servers = await listServers();
  const statsByServerId = await getServerInventoryStatsMap(servers.map((server) => server.id));

  return servers.map((server) => {
    const stats = statsByServerId.get(server.id) ?? {
      savedRuleCount: 0,
      remoteRuleCount: 0,
      portFindingCount: 0,
    };

    return {
      ...server,
      savedRuleCount: stats.savedRuleCount,
      portFindingCount: stats.portFindingCount,
    };
  });
}

export async function getServerById(id: string): Promise<Server | null> {
  return db.server.findUnique({ where: { id } });
}

export async function resolveServerForRoute(rawParam: string) {
  const decoded = decodeServerPathSegment(rawParam);
  if (!decoded) {
    return { kind: "not-found" as const };
  }

  const byId = await db.server.findUnique({
    where: { id: decoded },
    include: {
      identity: {
        select: { id: true, name: true, username: true, authMethod: true },
      },
    },
  });

  if (byId) {
    return { kind: "found" as const, server: byId };
  }

  // Backward-compatible redirect for legacy /servers/<host> bookmarks when unambiguous
  const matches = await db.server.findMany({
    where: { host: { equals: decoded, mode: "insensitive" } },
    select: { id: true },
    take: 2,
  });

  if (matches.length === 1 && matches[0]) {
    return { kind: "redirect" as const, serverId: matches[0].id };
  }

  return { kind: "not-found" as const };
}

export async function createServer(
  input: ServerInput,
  userId: string,
): Promise<{ success: true; server: Server } | { success: false; error: string }> {
  const duplicate = await findServerByConnection(
    input.host,
    input.port,
    input.identityId,
  );
  if (duplicate) {
    return { success: false, error: SERVER_DUPLICATE_ERROR };
  }

  const conflict = await awgHostConflict(input.host, input.useAwg);
  if (conflict) {
    return { success: false, error: conflict };
  }

  const identity = await resolveIdentitySecrets(input.identityId);

  const verify = () =>
    verifyServerSsh({
      host: input.host,
      port: input.port,
      username: identity.username,
      authMethod: identity.authMethod,
      password: identity.password,
      privateKey: identity.privateKey,
      passphrase: identity.passphrase,
      useAwg: input.useAwg,
    });
  let sshResult;
  try {
    sshResult = input.useAwg ? await awgGate.shared(verify) : await verify();
  } catch (error) {
    if (input.useAwg) {
      await reconcileAwgRoutes().catch(() => undefined);
    }
    const message = sanitizeRemoteOperationError(error, SSH_SAVE_FAILURE);
    await createOperationLog({
      userId,
      type: "server.create",
      status: "FAILED",
      message,
      metadata: { host: input.host },
    });
    return { success: false, error: message };
  }

  if (!sshResult.success) {
    if (input.useAwg) {
      await reconcileAwgRoutes().catch(() => undefined);
    }
    await createOperationLog({
      userId,
      type: "server.create",
      status: "FAILED",
      message: sshResult.message,
      metadata: { host: input.host },
    });
    return { success: false, error: sshResult.message };
  }

  let server: Server;
  try {
    server = await db.server.create({
      data: {
        name: input.name,
        host: input.host,
        port: input.port,
        identityId: input.identityId,
        sshHostKeyFingerprint: sshResult.hostKeyFingerprint ?? null,
        sshHostKeyVerified: Boolean(sshResult.hostKeyFingerprint),
        useAwg: input.useAwg,
      },
    });
  } catch (error) {
    if (input.useAwg) {
      await reconcileAwgRoutes().catch(() => undefined);
    }
    if (
      error instanceof PrismaClient.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return { success: false, error: SERVER_DUPLICATE_ERROR };
    }
    throw error;
  }

  await createAuditEvent({
    userId,
    action: "SERVER_CREATED",
    entityType: "server",
    entityId: server.id,
    metadata: { name: server.name, host: server.host },
  });

  if (input.useAwg) {
    await reconcileAwgRoutes().catch(() => undefined);
  }

  await createOperationLog({
    serverId: server.id,
    userId,
    type: "server.create",
    status: "SUCCESS",
    message: "messages.server_create_complete",
    metadata: {
      messageI18n: {
        key: "messages.server_create_complete",
        params: { name: server.name },
      },
    },
  });

  return { success: true, server };
}

export async function updateServer(
  id: string,
  input: ServerInput,
  userId: string,
): Promise<{ success: true; server: Server } | { success: false; error: string }> {
  return runForServer(id, async () => {
    const existing = await db.server.findUnique({ where: { id } });
    if (!existing) {
      return { success: false, error: "Server not found" };
    }

    const duplicate = await findServerByConnection(
      input.host,
      input.port,
      input.identityId,
      id,
    );
    if (duplicate) {
      return { success: false, error: SERVER_DUPLICATE_ERROR };
    }

    const conflict = await awgHostConflict(input.host, input.useAwg, id);
    if (conflict) {
      return { success: false, error: conflict };
    }

    const hostChanged =
      existing.host.toLowerCase() !== input.host.toLowerCase() || existing.port !== input.port;
    const expectedHostKeyFingerprint = hostChanged
      ? null
      : existing.sshHostKeyFingerprint;

    const identity = await resolveIdentitySecrets(input.identityId);

    const verify = () =>
      verifyServerSsh({
        host: input.host,
        port: input.port,
        username: identity.username,
        authMethod: identity.authMethod,
        password: identity.password,
        privateKey: identity.privateKey,
        passphrase: identity.passphrase,
        expectedHostKeyFingerprint,
        useAwg: input.useAwg,
      });
    let sshResult;
    try {
      sshResult = input.useAwg ? await awgGate.shared(verify) : await verify();
    } catch (error) {
      if (input.useAwg || existing.useAwg) {
        await reconcileAwgRoutes().catch(() => undefined);
      }
      return { success: false, error: sanitizeRemoteOperationError(error, SSH_SAVE_FAILURE) };
    }

    if (!sshResult.success) {
      if (input.useAwg || existing.useAwg) {
        await reconcileAwgRoutes().catch(() => undefined);
      }
      return { success: false, error: sshResult.message };
    }

    let server: Server;
    try {
      server = await db.server.update({
        where: { id },
        data: {
          name: input.name,
          host: input.host,
          port: input.port,
          identityId: input.identityId,
          useAwg: input.useAwg,
          sshHostKeyFingerprint: hostChanged
            ? (sshResult.hostKeyFingerprint ?? null)
            : (sshResult.hostKeyFingerprint ?? existing.sshHostKeyFingerprint),
          sshHostKeyVerified: hostChanged
            ? Boolean(sshResult.hostKeyFingerprint)
            : existing.sshHostKeyVerified || Boolean(sshResult.hostKeyFingerprint),
        },
      });
    } catch (error) {
      if (input.useAwg || existing.useAwg) {
        await reconcileAwgRoutes().catch(() => undefined);
      }
      if (
        error instanceof PrismaClient.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        return { success: false, error: SERVER_DUPLICATE_ERROR };
      }
      throw error;
    }

    if (input.useAwg || existing.useAwg) {
      await reconcileAwgRoutes().catch(() => undefined);
    }

    await createAuditEvent({
      userId,
      action: "SERVER_UPDATED",
      entityType: "server",
      entityId: server.id,
      metadata: { useAwg: server.useAwg },
    });

    return { success: true, server };
  });
}

export async function upsertServerFromConfig(
  input: {
    name: string;
    host: string;
    port: number;
    identityId: string;
    sshHostKeyFingerprint?: string | null;
    sshHostKeyVerified?: boolean;
    useAwg?: boolean;
  },
  userId: string,
  options?: { tx?: Prisma.TransactionClient; skipAudit?: boolean },
): Promise<{ success: true; server: Server } | { success: false; error: string }> {
  const serverDb = options?.tx ?? db;
  const existing = await serverDb.server.findFirst({
    where: {
      host: { equals: input.host, mode: "insensitive" },
      port: input.port,
      identityId: input.identityId,
    },
  });

  if (existing) {
    const incomingFingerprint = input.sshHostKeyFingerprint ?? null;
    const sameTargetAndKey =
      existing.host.toLowerCase() === input.host.toLowerCase() &&
      existing.port === input.port &&
      (existing.sshHostKeyFingerprint ?? null) === incomingFingerprint;
    const sshHostKeyVerified =
      input.sshHostKeyVerified !== undefined
        ? input.sshHostKeyVerified
        : sameTargetAndKey
          ? existing.sshHostKeyVerified
          : false;

    const server = await serverDb.server.update({
      where: { id: existing.id },
      data: {
        name: input.name,
        host: input.host,
        port: input.port,
        identityId: input.identityId,
        sshHostKeyFingerprint: incomingFingerprint,
        sshHostKeyVerified,
        useAwg: input.useAwg ?? false,
      },
    });

    if (!options?.skipAudit) {
      await createAuditEvent({
        userId,
        action: "SERVER_UPDATED",
        entityType: "server",
        entityId: server.id,
        metadata: { name: server.name, host: server.host, source: "config-import" },
      });
    }

    return { success: true, server };
  }

  const server = await serverDb.server.create({
    data: {
      name: input.name,
      host: input.host,
      port: input.port,
      identityId: input.identityId,
      sshHostKeyFingerprint: input.sshHostKeyFingerprint ?? null,
      sshHostKeyVerified: input.sshHostKeyVerified ?? false,
      useAwg: input.useAwg ?? false,
    },
  });

  if (!options?.skipAudit) {
    await createAuditEvent({
      userId,
      action: "SERVER_CREATED",
      entityType: "server",
      entityId: server.id,
      metadata: { name: server.name, host: server.host, source: "config-import" },
    });
  }

  return { success: true, server };
}

export async function deleteServer(
  id: string,
  userId: string,
): Promise<{ success: true } | { success: false; error: string }> {
  if (isServerQueueBusy(id)) {
    return {
      success: false,
      error: "Cannot delete server while an operation is running",
    };
  }

  const outcome = await runForServer(id, async () => {
    const server = await db.server.findUnique({ where: { id } });
    if (!server) {
      return { success: false as const, error: "Server not found", deleted: null };
    }

    const [runningOperation, activeApply, activePortScan] = await Promise.all([
      db.operationLog.findFirst({
        where: { serverId: id, status: { in: ["PENDING", "RUNNING"] } },
        select: { id: true },
      }),
      db.applySession.findFirst({
        where: { serverId: id, status: { in: ["PENDING", "RUNNING"] } },
        select: { id: true },
      }),
      db.portScan.findFirst({
        where: { serverId: id, status: { in: ["PENDING", "RUNNING"] } },
        select: { id: true },
      }),
    ]);

    if (runningOperation || activeApply || activePortScan) {
      return {
        success: false as const,
        error: "Cannot delete server while an operation is running",
        deleted: null,
      };
    }

    await db.operationLog.updateMany({
      where: { serverId: id, status: { in: ["PENDING", "RUNNING"] } },
      data: { status: "CANCELLED", message: "messages.operation_cancelled" },
    });

    await db.server.delete({ where: { id } });
    return { success: true as const, deleted: server };
  });

  if (!outcome.success) {
    return { success: false, error: outcome.error };
  }

  clearServerQueue(id);
  if (outcome.deleted.useAwg) {
    await reconcileAwgRoutes().catch(() => undefined);
  }

  await createAuditEvent({
    userId,
    action: "SERVER_DELETED",
    entityType: "server",
    entityId: id,
    metadata: { name: outcome.deleted.name, host: outcome.deleted.host },
  });

  return { success: true };
}

export async function getServerSshConfig(serverId: string) {
  const server = await db.server.findUnique({
    where: { id: serverId },
    include: { identity: true },
  });

  if (!server) {
    throw new Error("Server not found");
  }

  const identity = await resolveIdentitySecrets(server.identityId);

  return {
    host: server.host,
    port: server.port,
    username: identity.username,
    authMethod: identity.authMethod,
    password: identity.password,
    privateKey: identity.privateKey,
    passphrase: identity.passphrase,
    expectedHostKeyFingerprint: server.sshHostKeyFingerprint,
    sshHostKeyVerified: server.sshHostKeyVerified,
    useAwg: server.useAwg,
  };
}

async function verifyServerSsh(config: {
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod | string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  expectedHostKeyFingerprint?: string | null;
  useAwg?: boolean;
}) {
  const host = config.useAwg ? await steerAwgDestinationUnlocked(config.host) : config.host;
  return verifySshConnection({
    host,
    port: config.port,
    username: config.username,
    password: config.password,
    privateKey: config.privateKey,
    passphrase: config.passphrase,
    expectedHostKeyFingerprint: config.expectedHostKeyFingerprint,
    pinnedHost: Boolean(config.useAwg),
  });
}
