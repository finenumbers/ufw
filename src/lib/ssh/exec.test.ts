import assert from "node:assert/strict";
import test from "node:test";

import { buildPrivilegedCommand, execSudo } from "@/lib/ssh/exec";
import { createHostKeyVerifier } from "@/lib/ssh/host-key";
import { loadNetworkInterfaces } from "@/lib/ssh/interfaces";
import { buildUfwAddCommand, UFW_COMMANDS } from "@/lib/ufw/commands";
import type { SshClient } from "@/lib/ssh/client";
import type { RuleCore } from "@/types/rule";

test("passwordless sudo uses sudo -n and wraps chained apt commands in bash -c", () => {
  assert.equal(
    buildPrivilegedCommand(UFW_COMMANDS.installDebian, { root: false }),
    "sudo -n bash -c 'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y ufw'",
  );
});

test("ufw commands force PATH and C locale and skip sudo for root", () => {
  assert.equal(
    buildPrivilegedCommand("ufw status numbered 2>&1", { root: true, password: true }),
    `bash -c 'export PATH="$PATH:/usr/sbin:/sbin" LC_ALL=C LANG=C; ufw status numbered 2>&1'`,
  );
  assert.equal(
    buildPrivilegedCommand("ufw status numbered 2>&1", { root: false, password: true }),
    `sudo -S -p '' bash -c 'export PATH="$PATH:/usr/sbin:/sbin" LC_ALL=C LANG=C; ufw status numbered 2>&1'`,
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
  assert.match(wrapped, /LC_ALL=C LANG=C/);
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

  assert.deepEqual(commands, [
    "id -u",
    `bash -c 'export PATH="$PATH:/usr/sbin:/sbin" LC_ALL=C LANG=C; ufw status numbered 2>&1'`,
    `bash -c 'export PATH="$PATH:/usr/sbin:/sbin" LC_ALL=C LANG=C; ufw status verbose 2>&1'`,
  ]);
});

test("a failed id check falls back to sudo -S -p ''", async () => {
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
    `sudo -S -p '' bash -c 'export PATH="$PATH:/usr/sbin:/sbin" LC_ALL=C LANG=C; ufw status'`,
  ]);
});

test("createHostKeyVerifier captures fingerprint on expected match and rejects mismatch", () => {
  const matching = createHostKeyVerifier("SHA256:abc");
  assert.equal(matching.verifier("SHA256:abc"), true);
  assert.equal(matching.getCaptured(), "SHA256:abc");

  const mismatched = createHostKeyVerifier("SHA256:abc");
  assert.equal(mismatched.verifier("SHA256:xyz"), false);
  assert.equal(mismatched.getCaptured(), null);
});

test("loadNetworkInterfaces strips @peer suffixes and ignores stderr noise", async () => {
  const client = {
    exec: async (command: string) => {
      if (command.startsWith("ip -o link")) {
        return {
          code: 0,
          stdout: "lo\neth0@if12\nwg0\n",
          stderr: "warning: ignored stderr line\n",
        };
      }
      return { code: 1, stdout: "", stderr: "error" };
    },
  } as unknown as SshClient;

  const interfaces = await loadNetworkInterfaces(client);
  assert.deepEqual(interfaces, ["eth0", "lo", "wg0"]);
});
