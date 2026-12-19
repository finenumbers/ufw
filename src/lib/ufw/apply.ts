import { execSudo, combineExecOutput } from "@/lib/ssh/exec";
import type { SshClient } from "@/lib/ssh/client";
import { UFW_COMMANDS, buildAllowSshCommand } from "@/lib/ufw/commands";
import { parseUfwStatusAndRules, readUfwStatusLine } from "@/lib/ufw/parser";
import {
  classifyMissingStatus,
  classifyParsedStatus,
  flagsForRead,
  outputLooksLikeUfwRules,
} from "@/lib/ufw/read-state";
import type { ApplyPlan } from "@/types/apply";
import type { ParsedRemoteRule, UfwDetectionResult, UfwReadState } from "@/types/ufw";
import { createChildLogger } from "@/lib/logger";

const log = createChildLogger("ufw-apply");

export type ApplyExecutionResult = {
  success: boolean;
  partial?: boolean;
  executedCommands: string[];
  errors: string[];
  refreshedStatus?: string;
};

export type ApplyProgressEvent = {
  index: number;
  total: number;
  item: ApplyPlan["items"][number];
  status: "RUNNING" | "SUCCESS" | "FAILED";
  error?: string;
};

export async function executeApplyPlan(
  client: SshClient,
  plan: ApplyPlan,
  sudoPassword?: string,
  options?: {
    onProgress?: (event: ApplyProgressEvent) => void | Promise<void>;
    exec?: typeof execSudo;
  },
): Promise<ApplyExecutionResult> {
  const runExec = options?.exec ?? execSudo;
  const executedCommands: string[] = [];
  const errors: string[] = [];
  const total = plan.items.length;
  let stoppedEarly = false;
  let successCount = 0;

  for (let index = 0; index < plan.items.length; index += 1) {
    const item = plan.items[index];
    if (!item.remoteCommand) {
      const error = `Missing UFW command for ${item.action} (${item.fingerprint})`;
      errors.push(error);
      await options?.onProgress?.({ index, total, item, status: "FAILED", error });
      stoppedEarly = true;
      break;
    }

    await options?.onProgress?.({ index, total, item, status: "RUNNING" });

    log.info({ command: item.remoteCommand, action: item.action }, "Executing UFW command");
    const result = await runExec(client, item.remoteCommand, sudoPassword);
    executedCommands.push(item.remoteCommand);

    if (result.code !== 0) {
      const error = result.stderr || result.stdout || `Command failed: ${item.remoteCommand}`;
      errors.push(error);
      await options?.onProgress?.({ index, total, item, status: "FAILED", error });
      stoppedEarly = true;
      break;
    }

    await options?.onProgress?.({ index, total, item, status: "SUCCESS" });
    successCount += 1;
  }

  if (plan.items.length > 0 && executedCommands.length === 0) {
    return {
      success: false,
      partial: false,
      executedCommands,
      errors: errors.length > 0 ? errors : ["No UFW commands were executed"],
    };
  }

  if (stoppedEarly) {
    return {
      success: false,
      partial: successCount > 0,
      executedCommands,
      errors,
    };
  }

  const statusResult = await runExec(
    client,
    UFW_COMMANDS.statusNumbered,
    sudoPassword,
  );

  if (statusResult.code !== 0 || statusResult.truncated) {
    const error = statusResult.truncated
      ? "UFW status output was truncated after apply"
      : statusResult.stderr ||
        statusResult.stdout ||
        "Failed to read UFW status after apply";
    errors.push(error);
    return {
      success: false,
      partial: successCount > 0,
      executedCommands,
      errors,
      refreshedStatus: statusResult.stdout,
    };
  }

  return {
    success: errors.length === 0,
    partial: false,
    executedCommands,
    errors,
    refreshedStatus: statusResult.stdout,
  };
}

export async function installUfw(
  client: SshClient,
  sudoPassword?: string,
): Promise<{ success: boolean; message: string }> {
  const result = await execSudo(client, UFW_COMMANDS.installDebian, sudoPassword);
  if (result.code !== 0) {
    return { success: false, message: result.stderr || result.stdout };
  }
  return { success: true, message: "UFW installed successfully" };
}

export async function enableUfw(
  client: SshClient,
  sudoPassword?: string,
  sshPort = 22,
): Promise<{ success: boolean; message: string }> {
  const allowResult = await execSudo(
    client,
    buildAllowSshCommand(sshPort),
    sudoPassword,
  );
  if (allowResult.code !== 0) {
    return { success: false, message: allowResult.stderr || allowResult.stdout };
  }

  const result = await execSudo(client, UFW_COMMANDS.enable, sudoPassword);
  if (result.code !== 0) {
    return { success: false, message: result.stderr || result.stdout };
  }
  return { success: true, message: "UFW enabled successfully" };
}

async function detectUfwInstalled(
  client: SshClient,
  sudoPassword?: string,
): Promise<boolean> {
  const versionResult = await execSudo(client, UFW_COMMANDS.version, sudoPassword);
  const versionOutput = combineExecOutput(versionResult);
  if (/ufw\s+\d+/i.test(versionOutput)) {
    return true;
  }

  const pathResult = await client.exec(UFW_COMMANDS.checkInstalled);
  const pathLine = pathResult.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
  return pathLine === "installed";
}

export type UfwLoadResult = {
  rawStatus: string;
  read: UfwReadState;
  rules: ParsedRemoteRule[];
};

function settledStatus(rawStatus: string): UfwLoadResult | null {
  const line = readUfwStatusLine(rawStatus);
  if (!line) return null;

  const rules = line === "active" ? parseUfwStatusAndRules(rawStatus).rules : [];
  const read = classifyParsedStatus(rawStatus, rules, true);
  if (read !== "active" && read !== "inactive") return null;
  return { rawStatus, read, rules: read === "active" ? rules : [] };
}

function unreadableResult(rawStatus: string): UfwLoadResult {
  log.warn({ rawStatus: rawStatus.slice(0, 500) }, "UFW status unreadable");
  return { rawStatus, read: "unreadable", rules: [] };
}

export async function loadUfwStatusAndRules(
  client: SshClient,
  sudoPassword?: string,
): Promise<UfwLoadResult> {
  const numberedResult = await loadUfwRulesResult(client, sudoPassword);
  const numberedRaw = combineExecOutput(numberedResult);
  if (numberedResult.truncated) {
    return unreadableResult(numberedRaw);
  }
  if (numberedResult.code === 0) {
    const numbered = settledStatus(numberedRaw);
    if (numbered) return numbered;
    if (readUfwStatusLine(numberedRaw) === "active") {
      return unreadableResult(numberedRaw);
    }
  }

  const verboseResult = await execSudo(client, UFW_COMMANDS.statusVerbose, sudoPassword);
  const verboseRaw = combineExecOutput(verboseResult);
  if (verboseResult.truncated) {
    return unreadableResult(verboseRaw);
  }
  if (verboseResult.code === 0) {
    const verbose = settledStatus(verboseRaw);
    if (verbose) return verbose;
  }

  const rawStatus = verboseRaw || numberedRaw || "UFW not installed";
  if (
    (readUfwStatusLine(numberedRaw) === "active" &&
      outputLooksLikeUfwRules(numberedRaw) &&
      parseUfwStatusAndRules(numberedRaw).rules.length === 0) ||
    (readUfwStatusLine(verboseRaw) === "active" &&
      outputLooksLikeUfwRules(verboseRaw) &&
      parseUfwStatusAndRules(verboseRaw).rules.length === 0)
  ) {
    return unreadableResult(rawStatus);
  }

  const binaryPresent = await detectUfwInstalled(client, sudoPassword);
  const read = classifyMissingStatus(rawStatus, binaryPresent);
  if (read === "unreadable") return unreadableResult(rawStatus);
  return { rawStatus, read, rules: [] };
}

export function ufwDetectionFromLoad(
  loaded: UfwLoadResult,
  interfaces: string[],
): UfwDetectionResult {
  const flags = flagsForRead(loaded.read);
  return {
    installed: flags.installed,
    active: flags.active,
    read: loaded.read,
    status: {
      installed: flags.installed,
      active: flags.active,
      rawStatus: loaded.rawStatus,
    },
    rules: loaded.read === "active" ? loaded.rules : [],
    interfaces,
  };
}

export function parseRefreshedUfwStatus(rawStatus: string): UfwLoadResult | null {
  return settledStatus(rawStatus);
}

async function loadUfwRulesResult(
  client: SshClient,
  sudoPassword?: string,
) {
  return execSudo(client, UFW_COMMANDS.statusNumbered, sudoPassword);
}
