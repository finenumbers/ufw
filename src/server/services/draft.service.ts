import type { DraftRule, DraftSession, Prisma } from "@prisma/client";

import { db } from "@/lib/db";
import { computeFingerprint } from "@/lib/ufw/fingerprint";
import { resolveRuleOriginState } from "@/lib/ufw/origin-state";
import { generateId } from "@/lib/utils";
import type { RuleDraftInput } from "@/types/rule";
import { createAuditEvent } from "@/server/services/audit.service";
import { syncRuleRecordsFromDraft } from "@/server/services/snapshot.service";

type DraftSessionWithRules = DraftSession & { rules: DraftRule[] };

function resolveDraftOriginState(
  row: RuleDraftInput,
  remoteFingerprints: Set<string>,
  localFingerprints: Set<string>,
) {
  const fingerprint = row.fingerprint || computeFingerprint(row.core);
  return resolveRuleOriginState(fingerprint, remoteFingerprints, localFingerprints);
}

async function lockDraftKey(tx: Prisma.TransactionClient, serverId: string, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${serverId}:${userId}`}))`;
}

async function loadFingerprintsInTx(tx: Prisma.TransactionClient, serverId: string) {
  const [snapshot, localRecords] = await Promise.all([
    tx.serverSnapshot.findFirst({
      where: { serverId },
      orderBy: { capturedAt: "desc" },
      select: { rules: { select: { fingerprint: true } } },
    }),
    tx.ruleRecord.findMany({
      where: { serverId },
      select: { fingerprint: true },
    }),
  ]);

  return {
    remoteFingerprints: new Set(snapshot?.rules.map((rule) => rule.fingerprint) ?? []),
    localFingerprints: new Set(localRecords.map((rule) => rule.fingerprint)),
  };
}

async function getOrCreateDraftSessionInTx(
  tx: Prisma.TransactionClient,
  serverId: string,
  userId: string,
  includeRules: boolean,
): Promise<DraftSessionWithRules | DraftSession> {
  const existing = await tx.draftSession.findFirst({
    where: { serverId, userId, isActive: true },
    include: includeRules ? { rules: { orderBy: { sortOrder: "asc" } } } : undefined,
  });

  if (existing) {
    return existing;
  }

  return tx.draftSession.create({
    data: { serverId, userId, isActive: true, isSeeded: false },
    include: includeRules ? { rules: { orderBy: { sortOrder: "asc" } } } : undefined,
  });
}

async function syncOriginStatesInTx(
  tx: Prisma.TransactionClient,
  serverId: string,
  session: DraftSessionWithRules,
): Promise<void> {
  const { remoteFingerprints, localFingerprints } = await loadFingerprintsInTx(tx, serverId);

  for (const rule of session.rules) {
    const originState = resolveRuleOriginState(
      rule.fingerprint,
      remoteFingerprints,
      localFingerprints,
    );
    if (originState !== rule.originState) {
      await tx.draftRule.update({
        where: { id: rule.id },
        data: { originState },
      });
    }
  }
}

export async function getOrCreateDraftSession(
  serverId: string,
  userId: string,
  options?: { includeRules?: true },
): Promise<DraftSessionWithRules>;
export async function getOrCreateDraftSession(
  serverId: string,
  userId: string,
  options: { includeRules: false },
): Promise<DraftSession>;
export async function getOrCreateDraftSession(
  serverId: string,
  userId: string,
  options?: { includeRules?: boolean },
): Promise<DraftSessionWithRules | DraftSession> {
  const includeRules = options?.includeRules ?? true;

  return db.$transaction(async (tx) => {
    await lockDraftKey(tx, serverId, userId);
    return getOrCreateDraftSessionInTx(tx, serverId, userId, includeRules);
  });
}

export async function seedDraftFromUnifiedRules(
  serverId: string,
  userId: string,
  rows: RuleDraftInput[],
  options?: { savedAt?: Date | null },
) {
  return db.$transaction(async (tx) => {
    await lockDraftKey(tx, serverId, userId);

    await tx.draftSession.deleteMany({
      where: { serverId, userId },
    });

    const created = await tx.draftSession.create({
      data: {
        serverId,
        userId,
        isActive: true,
        isSeeded: true,
        savedAt: options?.savedAt !== undefined ? options.savedAt : null,
        rules: {
          create: rows.map((row, index) => ({
            clientRowId: row.clientRowId || generateId(),
            fingerprint: row.fingerprint || computeFingerprint(row.core),
            sortOrder: row.sortOrder ?? index,
            action: row.core.action,
            direction: row.core.direction ?? null,
            interface: row.core.interface ?? null,
            protocol: row.core.protocol ?? null,
            fromAddress: row.core.fromAddress ?? null,
            fromPort: row.core.fromPort ?? null,
            toAddress: row.core.toAddress ?? null,
            toPort: row.core.toPort ?? null,
            appName: row.core.appName ?? null,
            logMode: row.core.logMode,
            ruleComment: row.core.ruleComment ?? null,
            ipv6: row.core.ipv6,
            group: row.ui.group ?? null,
            name: row.ui.name ?? null,
            notes: row.ui.notes ?? null,
            originState: row.originState,
            isDeleted: row.isDeleted ?? false,
          })),
        },
      },
      include: { rules: { orderBy: { sortOrder: "asc" } } },
    });

    return created;
  });
}

export async function replaceDraftSessionRules(
  serverId: string,
  userId: string,
  rows: RuleDraftInput[],
) {
  return db.$transaction(async (tx) => {
    await lockDraftKey(tx, serverId, userId);
    const session = (await getOrCreateDraftSessionInTx(
      tx,
      serverId,
      userId,
      false,
    )) as DraftSession;
    const { remoteFingerprints, localFingerprints } = await loadFingerprintsInTx(tx, serverId);

    await tx.draftRule.deleteMany({ where: { draftSessionId: session.id } });
    if (rows.length > 0) {
      await tx.draftRule.createMany({
        data: rows.map((row, index) => {
          const fingerprint = row.fingerprint || computeFingerprint(row.core);
          const originState = resolveDraftOriginState(
            row,
            remoteFingerprints,
            localFingerprints,
          );

          return {
            draftSessionId: session.id,
            clientRowId: row.clientRowId || generateId(),
            fingerprint,
            sortOrder: row.sortOrder ?? index,
            action: row.core.action,
            direction: row.core.direction ?? null,
            interface: row.core.interface ?? null,
            protocol: row.core.protocol ?? null,
            fromAddress: row.core.fromAddress ?? null,
            fromPort: row.core.fromPort ?? null,
            toAddress: row.core.toAddress ?? null,
            toPort: row.core.toPort ?? null,
            appName: row.core.appName ?? null,
            logMode: row.core.logMode,
            ruleComment: row.core.ruleComment ?? null,
            ipv6: row.core.ipv6,
            group: row.ui.group ?? null,
            name: row.ui.name ?? null,
            notes: row.ui.notes ?? null,
            originState,
            isDeleted: row.isDeleted ?? false,
          };
        }),
      });
    }

    return tx.draftSession.update({
      where: { id: session.id },
      data: { savedAt: null, isSeeded: true },
      include: { rules: { orderBy: { sortOrder: "asc" } } },
    });
  });
}

export async function updateDraftRules(
  serverId: string,
  userId: string,
  rows: RuleDraftInput[],
) {
  const updated = await db.$transaction(async (tx) => {
    await lockDraftKey(tx, serverId, userId);
    const session = (await getOrCreateDraftSessionInTx(
      tx,
      serverId,
      userId,
      false,
    )) as DraftSession;

    await syncRuleRecordsFromDraft(
      serverId,
      rows
        .filter((row) => !row.isDeleted)
        .map((row, index) => ({
          fingerprint: row.fingerprint || computeFingerprint(row.core),
          sortOrder: row.sortOrder ?? index,
          core: row.core,
          ui: row.ui,
        })),
      tx,
    );

    const { remoteFingerprints, localFingerprints } = await loadFingerprintsInTx(tx, serverId);

    await tx.draftRule.deleteMany({ where: { draftSessionId: session.id } });
    if (rows.length > 0) {
      await tx.draftRule.createMany({
        data: rows.map((row, index) => {
          const fingerprint = row.fingerprint || computeFingerprint(row.core);
          const originState = resolveDraftOriginState(
            row,
            remoteFingerprints,
            localFingerprints,
          );

          return {
            draftSessionId: session.id,
            clientRowId: row.clientRowId,
            fingerprint,
            sortOrder: row.sortOrder ?? index,
            action: row.core.action,
            direction: row.core.direction ?? null,
            interface: row.core.interface ?? null,
            protocol: row.core.protocol ?? null,
            fromAddress: row.core.fromAddress ?? null,
            fromPort: row.core.fromPort ?? null,
            toAddress: row.core.toAddress ?? null,
            toPort: row.core.toPort ?? null,
            appName: row.core.appName ?? null,
            logMode: row.core.logMode,
            ruleComment: row.core.ruleComment ?? null,
            ipv6: row.core.ipv6,
            group: row.ui.group ?? null,
            name: row.ui.name ?? null,
            notes: row.ui.notes ?? null,
            originState,
            isDeleted: row.isDeleted ?? false,
          };
        }),
      });
    }

    return tx.draftSession.update({
      where: { id: session.id },
      data: { savedAt: new Date(), isSeeded: true },
      include: { rules: { orderBy: { sortOrder: "asc" } } },
    });
  });

  await createAuditEvent({
    userId,
    action: "DRAFT_SAVED",
    entityType: "server",
    entityId: serverId,
    metadata: { rulesCount: rows.length },
  });

  return updated;
}

export async function syncDraftOriginStates(serverId: string, userId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    await lockDraftKey(tx, serverId, userId);
    const session = (await getOrCreateDraftSessionInTx(
      tx,
      serverId,
      userId,
      true,
    )) as DraftSessionWithRules;
    await syncOriginStatesInTx(tx, serverId, session);
  });
}

export async function getDistinctRuleTableMetadata(
  serverId: string,
  userId: string,
): Promise<{ groups: string[]; names: string[] }> {
  const rows = await db.$queryRaw<Array<{ kind: string; value: string }>>`
    SELECT DISTINCT 'GROUP' AS kind, BTRIM(dr."group") AS value
    FROM "draft_rule" dr
    INNER JOIN "draft_session" ds ON ds."id" = dr."draftSessionId"
    WHERE ds."serverId" = ${serverId}
      AND ds."userId" = ${userId}
      AND ds."isActive" = true
      AND dr."isDeleted" = false
      AND dr."group" IS NOT NULL
      AND BTRIM(dr."group") <> ''
    UNION
    SELECT DISTINCT 'NAME' AS kind, BTRIM(dr."name") AS value
    FROM "draft_rule" dr
    INNER JOIN "draft_session" ds ON ds."id" = dr."draftSessionId"
    WHERE ds."serverId" = ${serverId}
      AND ds."userId" = ${userId}
      AND ds."isActive" = true
      AND dr."isDeleted" = false
      AND dr."name" IS NOT NULL
      AND BTRIM(dr."name") <> ''
    UNION
    SELECT DISTINCT 'GROUP' AS kind, BTRIM(rr."group") AS value
    FROM "rule_record" rr
    WHERE rr."serverId" = ${serverId}
      AND rr."group" IS NOT NULL
      AND BTRIM(rr."group") <> ''
    UNION
    SELECT DISTINCT 'NAME' AS kind, BTRIM(rr."name") AS value
    FROM "rule_record" rr
    WHERE rr."serverId" = ${serverId}
      AND rr."name" IS NOT NULL
      AND BTRIM(rr."name") <> ''
  `;

  const groups: string[] = [];
  const names: string[] = [];
  for (const row of rows) {
    if (row.kind === "GROUP") {
      groups.push(row.value);
    } else if (row.kind === "NAME") {
      names.push(row.value);
    }
  }

  groups.sort((a, b) => a.localeCompare(b));
  names.sort((a, b) => a.localeCompare(b));
  return { groups, names };
}

export async function getDraftRules(serverId: string, userId: string) {
  const session = await getOrCreateDraftSession(serverId, userId);
  return session.rules;
}
