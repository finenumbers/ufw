import assert from "node:assert/strict";
import test from "node:test";

import { buildPrivilegedCommand, execSudo } from "@/lib/ssh/exec";
import { buildUfwAddCommand, UFW_COMMANDS } from "@/lib/ufw/commands";
import type { SshClient } from "@/lib/ssh/client";
import type { RuleCore } from "@/types/rule";

test("passwordless sudo wraps chained apt commands in bash -c", () => {
  assert.equal(
    buildPrivilegedCommand(UFW_COMMANDS.installDebian, { root: false }),
    "sudo bash -c 'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y ufw'",
  );
});

test("ufw commands force the C locale and skip sudo for root", () => {
  assert.equal(
    buildPrivilegedCommand("ufw status numbered 2>&1", { root: true, password: true }),
    "bash -c 'export LC_ALL=C LANG=C; /usr/sbin/ufw status numbered 2>&1'",
  );
  assert.equal(
    buildPrivilegedCommand("ufw status numbered 2>&1", { root: false, password: true }),
    "sudo -S bash -c 'export LC_ALL=C LANG=C; /usr/sbin/ufw status numbered 2>&1'",
  );
});

test("privileged ufw command keeps a quoted comment inside one shell argument", () => {
  const core: RuleCore = {
    action: "ALLOW",
    direction: "IN",
    fromAddress: "95.163.183.223",
    logMode: "NONE",
    ruleComment: "it's fine",
    ipv6: false,
  };
  const wrapped = buildPrivilegedCommand(buildUfwAddCommand(core), { root: true });
  assert.match(wrapped, /^bash -c '(?:[^']|'\\'')*'$/);
  assert.match(wrapped, /export LC_ALL=C LANG=C/);
  assert.match(wrapped, /95\.163\.183\.223/);
  assert.doesNotMatch(wrapped, /\bsudo\b/);
});

test("root exec does not call sudo even when an SSH password is stored", async () => {
  const commands: string[] = [];
  const client = {
    exec: async (command: string) => {
      commands.push(command);
      if (command === "id -u") return { code: 0, stdout: "0\n", stderr: "" };
      return { code: 0, stdout: "Status: active", stderr: "" };
    },
    execWithStdin: async () => {
      throw new Error("sudo stdin should not be used for root");
    },
  } as unknown as SshClient;

  await execSudo(client, "ufw status numbered 2>&1", "secret");
  await execSudo(client, UFW_COMMANDS.statusVerbose, "secret");

  assert.deepEqual(
    commands,
    [
      "id -u",
      "bash -c 'export LC_ALL=C LANG=C; /usr/sbin/ufw status numbered 2>&1'",
      "bash -c 'export LC_ALL=C LANG=C; /usr/sbin/ufw status verbose 2>&1'",
    ],
  );
});

test("a failed id check falls back to sudo", async () => {
  const commands: string[] = [];
  const client = {
    exec: async (command: string) => {
      commands.push(command);
      if (command === "id -u") throw new Error("id failed");
      return { code: 0, stdout: "", stderr: "" };
    },
    execWithStdin: async (command: string) => {
      commands.push(command);
      return { code: 0, stdout: "", stderr: "" };
    },
  } as unknown as SshClient;

  await execSudo(client, "ufw status", "secret");
  assert.deepEqual(commands, [
    "id -u",
    "sudo -S bash -c 'export LC_ALL=C LANG=C; /usr/sbin/ufw status'",
  ]);
});
