import type { SshClient } from "@/lib/ssh/client";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function prepareRemoteCommand(command: string): string {
  if (!/^ufw\b/.test(command)) return command;
  const ufwCommand = command.replace(/^ufw\b/, "/usr/sbin/ufw");
  return `export LC_ALL=C LANG=C; ${ufwCommand}`;
}

export function buildPrivilegedCommand(
  command: string,
  options: { root: boolean; password?: boolean },
): string {
  const quoted = shellQuote(prepareRemoteCommand(command));
  if (options.root) return `bash -c ${quoted}`;
  if (options.password) return `sudo -S bash -c ${quoted}`;
  return `sudo bash -c ${quoted}`;
}

const rootCache = new WeakMap<SshClient, Promise<boolean>>();

function lastNonEmptyLine(value: string): string {
  return value.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
}

async function isRootUser(client: SshClient): Promise<boolean> {
  let pending = rootCache.get(client);
  if (!pending) {
    pending = client.exec("id -u").then(
      (result) => lastNonEmptyLine(result.stdout) === "0",
      () => false,
    );
    rootCache.set(client, pending);
  }
  return pending;
}

export async function execCommand(
  client: SshClient,
  command: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return client.exec(command);
}

export function combineExecOutput(result: {
  stdout: string;
  stderr: string;
}): string {
  return [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
}

export async function execSudo(
  client: SshClient,
  command: string,
  password?: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  const root = await isRootUser(client);
  const wrapped = buildPrivilegedCommand(command, { root, password: Boolean(password) });

  if (!root && password) {
    return client.execWithStdin(wrapped, `${password}\n`);
  }

  return client.exec(wrapped);
}
