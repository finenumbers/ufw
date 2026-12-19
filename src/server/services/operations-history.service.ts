import { db } from "@/lib/db";

export async function clearOperationsHistory(
  userId: string,
): Promise<{ success: true } | { success: false; error: string }> {
  return db.$transaction(async (tx) => {
    const activeOperation = await tx.operationLog.findFirst({
      where: { status: { in: ["PENDING", "RUNNING"] } },
      select: { id: true },
    });

    if (activeOperation) {
      return {
        success: false as const,
        error: "RUNNING_OPERATION",
      };
    }

    const [operationCount, auditCount] = await Promise.all([
      tx.operationLog.count({
        where: { status: { notIn: ["PENDING", "RUNNING"] } },
      }),
      tx.auditEvent.count(),
    ]);

    const purgeAudit = await tx.auditEvent.create({
      data: {
        userId,
        action: "OPERATIONS_CLEARED",
        entityType: "operations",
        entityId: "history",
        metadata: {
          operationCount,
          auditCount,
        },
      },
    });

    await tx.operationLog.deleteMany({
      where: { status: { notIn: ["PENDING", "RUNNING"] } },
    });
    await tx.auditEvent.deleteMany({
      where: { id: { not: purgeAudit.id } },
    });

    return { success: true as const };
  });
}
