import { db } from "@/lib/db";

export class SetupAlreadyCompletedError extends Error {
  constructor() {
    super("Setup already completed");
    this.name = "SetupAlreadyCompletedError";
  }
}

export async function isSetupRequired(): Promise<boolean> {
  const count = await db.user.count();
  return count === 0;
}

export async function assertSetupAvailable(): Promise<void> {
  const userCount = await db.user.count();
  if (userCount > 0) {
    throw new SetupAlreadyCompletedError();
  }
}
