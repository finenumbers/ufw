import assert from "node:assert/strict";
import test from "node:test";

import { diffDesiredVsRemote, needsOrderResync } from "@/lib/ufw/diff";
import { buildApplyPlan, hasApplyChanges } from "@/lib/ufw/plan";
import type { UnifiedRuleRow } from "@/types/rule";
import type { ParsedRemoteRule } from "@/types/ufw";

function makeRow(
  fingerprint: string,
  sortOrder: number,
  port: string,
): UnifiedRuleRow {
  return {
    clientRowId: fingerprint,
    fingerprint,
    sortOrder,
    core: {
      action: "ALLOW",
      direction: "IN",
      interface: null,
      protocol: "TCP",
      fromAddress: "any",
      fromPort: null,
      toAddress: "any",
      toPort: port,
      appName: null,
      logMode: "NONE",
      ruleComment: null,
      ipv6: false,
    },
    ui: { group: null, name: port, notes: null },
    originState: "MATCHED",
    sources: { remote: true, local: true, draft: false },
  };
}

function makeRemote(
  fingerprint: string,
  ruleNumber: number,
  port: string,
): ParsedRemoteRule {
  const row = makeRow(fingerprint, ruleNumber - 1, port);
  return {
    fingerprint,
    ruleNumber,
    rawLine: "",
    core: row.core,
  };
}

test("needsOrderResync detects pure reorder", () => {
  const desired = [makeRow("a", 0, "22"), makeRow("b", 1, "80"), makeRow("c", 2, "443")];
  const remote = [makeRemote("a", 1, "22"), makeRemote("c", 2, "443"), makeRemote("b", 3, "80")];

  assert.equal(needsOrderResync(desired, remote), true);
});

test("needsOrderResync ignores matching order", () => {
  const desired = [makeRow("a", 0, "22"), makeRow("b", 1, "80")];
  const remote = [makeRemote("a", 1, "22"), makeRemote("b", 2, "80")];

  assert.equal(needsOrderResync(desired, remote), false);
});

test("buildApplyPlan minimally reorders rules with ufw insert without touching anchored SSH rule", () => {
  const desired = [makeRow("a", 0, "22"), makeRow("b", 1, "80"), makeRow("c", 2, "443")];
  const remote = [makeRemote("a", 1, "22"), makeRemote("c", 2, "443"), makeRemote("b", 3, "80")];
  const diff = diffDesiredVsRemote(desired, remote);
  const plan = buildApplyPlan(diff, desired, remote);

  assert.equal(diff.items.length, 0);
  assert.equal(hasApplyChanges(plan), true);
  assert.equal(plan.summary.removeCount, 0);
  assert.equal(plan.summary.addCount, 0);
  assert.equal(plan.summary.updateCount, 1);
  assert.equal(plan.summary.orderResync, true);
  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0]?.action, "REMOVE");
  assert.equal(plan.items[0]?.remoteCommand, "ufw --force delete 3");
  assert.equal(plan.items[1]?.action, "UPDATE");
  assert.equal(plan.items[1]?.fingerprint, "b");
  assert.match(plan.items[1]?.remoteCommand ?? "", /^ufw insert 2 allow in /);
  // SSH rule 'a' is never deleted
  assert.equal(
    plan.items.some((item) => item.fingerprint === "a"),
    false,
  );
});

test("buildApplyPlan inserts new rule in the middle with a single ufw insert and zero deletes", () => {
  const desired = [
    makeRow("a", 0, "22"),
    makeRow("new", 1, "8080"),
    makeRow("b", 2, "80"),
  ];
  const remote = [makeRemote("a", 1, "22"), makeRemote("b", 2, "80")];
  const diff = diffDesiredVsRemote(desired, remote);
  const plan = buildApplyPlan(diff, desired, remote);

  assert.equal(plan.summary.removeCount, 0);
  assert.equal(plan.summary.addCount, 1);
  assert.equal(plan.summary.updateCount, 0);
  assert.equal(plan.summary.orderResync, true);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0]?.fingerprint, "new");
  assert.match(plan.items[0]?.remoteCommand ?? "", /^ufw insert 2 allow in /);
});

test("buildApplyPlan throws UFW_STATUS_UNREADABLE when remote rules lack rule numbers", () => {
  const desired = [makeRow("b", 0, "80"), makeRow("a", 1, "22")];
  const remoteWithoutNumbers = [
    { ...makeRemote("a", 1, "22"), ruleNumber: undefined },
    { ...makeRemote("b", 2, "80"), ruleNumber: undefined },
  ];
  const diff = diffDesiredVsRemote(desired, remoteWithoutNumbers);

  assert.throws(
    () => buildApplyPlan(diff, desired, remoteWithoutNumbers),
    /UFW_STATUS_UNREADABLE/,
  );
});

test("buildApplyPlan keeps simple append add without order resync", () => {
  const desired = [makeRow("a", 0, "22"), makeRow("b", 1, "80"), makeRow("new", 2, "8080")];
  const remote = [makeRemote("a", 1, "22"), makeRemote("b", 2, "80")];
  const diff = diffDesiredVsRemote(desired, remote);
  const plan = buildApplyPlan(diff, desired, remote);

  assert.equal(needsOrderResync(desired, remote), false);
  assert.equal(plan.summary.addCount, 1);
  assert.equal(plan.summary.updateCount, 0);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0]?.action, "ADD");
  assert.ok(plan.items.every((item) => item.remoteCommand));
});

test("buildApplyPlan anchors SSH rule when swapping SSH and HTTP order", () => {
  const desired = [makeRow("b", 0, "80"), makeRow("a", 1, "22")];
  const remote = [makeRemote("a", 1, "22"), makeRemote("b", 2, "80")];
  const diff = diffDesiredVsRemote(desired, remote);
  const plan = buildApplyPlan(diff, desired, remote);

  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0]?.action, "REMOVE");
  assert.equal(plan.items[0]?.fingerprint, "b");
  assert.equal(plan.items[0]?.remoteCommand, "ufw --force delete 2");
  assert.equal(plan.items[1]?.action, "UPDATE");
  assert.equal(plan.items[1]?.fingerprint, "b");
  assert.match(plan.items[1]?.remoteCommand ?? "", /^ufw insert 1 allow in /);
});

test("buildApplyPlan inserts replacement SSH rule before deleting the old SSH rule", () => {
  const oldSsh = makeRemote("ssh-old", 1, "22");
  oldSsh.core = { ...oldSsh.core, fromAddress: "198.51.100.1" };
  const http = makeRemote("http", 2, "80");

  const newSsh = makeRow("ssh-new", 0, "22");
  newSsh.core = { ...newSsh.core, fromAddress: "203.0.113.5" };
  const desired = [newSsh, makeRow("http", 1, "80")];
  const remote = [oldSsh, http];

  const diff = diffDesiredVsRemote(desired, remote);
  const plan = buildApplyPlan(diff, desired, remote, { sshPort: 22 });

  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0]?.action, "ADD");
  assert.equal(plan.items[0]?.fingerprint, "ssh-new");
  assert.match(plan.items[0]?.remoteCommand ?? "", /^ufw insert 2 allow in from 203\.0\.113\.5 /);
  assert.equal(plan.items[1]?.action, "REMOVE");
  assert.equal(plan.items[1]?.fingerprint, "ssh-old");
  assert.equal(plan.items[1]?.remoteCommand, "ufw --force delete 1");
});

test("diffDesiredVsRemote and buildApplyPlan remove duplicate remote rules", () => {
  const desired = [makeRow("a", 0, "22"), makeRow("b", 1, "80")];
  const remote = [makeRemote("a", 1, "22"), makeRemote("b", 2, "80"), makeRemote("b", 3, "80")];

  const diff = diffDesiredVsRemote(desired, remote);
  const plan = buildApplyPlan(diff, desired, remote);

  assert.equal(plan.summary.removeCount, 1);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0]?.action, "REMOVE");
  assert.equal(plan.items[0]?.remoteCommand, "ufw --force delete 3");
});
