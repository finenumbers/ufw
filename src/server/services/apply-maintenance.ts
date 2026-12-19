import { db } from "@/lib/db";
import {
  getPortScanNaabuTimeoutMs,
  getPortScanNmapTimeoutMs,
} from "@/lib/port-scan/config";

const DEFAULT_RUNNING_MAX_AGE_MINUTES = 45;
const DEFAULT_PENDING_MAX_AGE_MINUTES = 60;
const PORT_SCAN_SWEEP_BUFFER_MS = 5 * 60_000;

export function getPortScanSweepMaxAgeMinutes(): number {
  const totalMs =
    getPortScanNaabuTimeoutMs() + getPortScanNmapTimeoutMs() + PORT_SCAN_SWEEP_BUFFER_MS;
  return Math.max(DEFAULT_RUNNING_MAX_AGE_MINUTES, Math.ceil(totalMs / 60_000));
}

function staleBefore(maxAgeMinutes: number): Date {
  return new Date(Date.now() - maxAgeMinutes * 60_000);
}

export async function sweepStaleApplySessions(
  maxAgeMinutes = DEFAULT_RUNNING_MAX_AGE_MINUTES,
): Promise<number> {
  const now = new Date();
  const where =
    maxAgeMinutes <= 0
      ? { status: "RUNNING" as const }
      : {
          status: "RUNNING" as const,
          OR: [{ confirmedAt: { lt: staleBefore(maxAgeMinutes) } }, { confirmedAt: null }],
        };

  const staleSessions = await db.applySession.findMany({
    where,
    select: { id: true },
  });

  if (staleSessions.length === 0) {
    return 0;
  }

  const staleIds = staleSessions.map((session) => session.id);
  const errorMessage =
    maxAgeMinutes <= 0 ? "Apply session interrupted by restart" : "Apply session timed out";

  const [sessionsResult] = await db.$transaction([
    db.applySession.updateMany({
      where: { id: { in: staleIds }, status: "RUNNING" },
      data: {
        status: "FAILED",
        errorMessage,
        completedAt: now,
      },
    }),
    db.applySessionItem.updateMany({
      where: {
        applySessionId: { in: staleIds },
        status: { in: ["PENDING", "RUNNING"] },
      },
      data: {
        status: "FAILED",
        errorMessage,
      },
    }),
  ]);

  return sessionsResult.count;
}

export async function sweepStalePendingApplySessions(
  maxAgeMinutes = DEFAULT_PENDING_MAX_AGE_MINUTES,
): Promise<number> {
  const now = new Date();
  const where =
    maxAgeMinutes <= 0
      ? { status: "PENDING" as const }
      : {
          status: "PENDING" as const,
          createdAt: { lt: staleBefore(maxAgeMinutes) },
        };

  const staleSessions = await db.applySession.findMany({
    where,
    select: { id: true },
  });

  if (staleSessions.length === 0) {
    return 0;
  }

  const staleIds = staleSessions.map((session) => session.id);
  const errorMessage =
    maxAgeMinutes <= 0 ? "Apply preview expired on restart" : "Apply preview expired";

  const [sessionsResult] = await db.$transaction([
    db.applySession.updateMany({
      where: { id: { in: staleIds }, status: "PENDING" },
      data: {
        status: "CANCELLED",
        completedAt: now,
        errorMessage,
      },
    }),
    db.applySessionItem.updateMany({
      where: {
        applySessionId: { in: staleIds },
        status: { in: ["PENDING", "RUNNING"] },
      },
      data: {
        status: "CANCELLED",
        errorMessage,
      },
    }),
  ]);

  return sessionsResult.count;
}

export async function sweepStalePendingOperationLogs(
  maxAgeMinutes = DEFAULT_PENDING_MAX_AGE_MINUTES,
): Promise<number> {
  const result = await db.operationLog.updateMany({
    where:
      maxAgeMinutes <= 0
        ? { status: "PENDING" }
        : {
            status: "PENDING",
            createdAt: { lt: staleBefore(maxAgeMinutes) },
          },
    data: {
      status: "CANCELLED",
      message: "messages.operation_cancelled",
    },
  });

  return result.count;
}

export async function sweepStaleRunningOperationLogs(
  maxAgeMinutes = DEFAULT_RUNNING_MAX_AGE_MINUTES,
): Promise<number> {
  const result = await db.operationLog.updateMany({
    where:
      maxAgeMinutes <= 0
        ? { status: "RUNNING" }
        : {
            status: "RUNNING",
            updatedAt: { lt: staleBefore(maxAgeMinutes) },
          },
    data: {
      status: "FAILED",
      message: "messages.operation_timed_out",
    },
  });

  return result.count;
}

export async function sweepStalePortScans(
  maxAgeMinutes = getPortScanSweepMaxAgeMinutes(),
): Promise<number> {
  const result = await db.portScan.updateMany({
    where:
      maxAgeMinutes <= 0
        ? { status: { in: ["RUNNING", "PENDING"] } }
        : {
            status: { in: ["RUNNING", "PENDING"] },
            startedAt: { lt: staleBefore(maxAgeMinutes) },
          },
    data: {
      status: "FAILED",
      errorMessage: maxAgeMinutes <= 0 ? "Port scan interrupted by restart" : "Port scan timed out",
      completedAt: new Date(),
    },
  });

  return result.count;
}

export async function prepareServersForMaintenanceOperation(options?: {
  startup?: boolean;
}): Promise<{
  applyRunning: number;
  applyPending: number;
  operationPending: number;
  operationRunning: number;
  portScans: number;
}> {
  const startup = options?.startup === true;
  const [applyRunning, applyPending, operationPending, operationRunning, portScans] =
    await Promise.all([
      sweepStaleApplySessions(startup ? 0 : DEFAULT_RUNNING_MAX_AGE_MINUTES),
      sweepStalePendingApplySessions(startup ? 0 : DEFAULT_PENDING_MAX_AGE_MINUTES),
      sweepStalePendingOperationLogs(startup ? 0 : DEFAULT_PENDING_MAX_AGE_MINUTES),
      sweepStaleRunningOperationLogs(startup ? 0 : DEFAULT_RUNNING_MAX_AGE_MINUTES),
      sweepStalePortScans(startup ? 0 : getPortScanSweepMaxAgeMinutes()),
    ]);

  return {
    applyRunning,
    applyPending,
    operationPending,
    operationRunning,
    portScans,
  };
}
