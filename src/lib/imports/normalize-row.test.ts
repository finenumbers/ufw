import assert from "node:assert/strict";
import test from "node:test";

import { alignImportCoreWithRemote } from "@/lib/imports/align-import-core";
import { parseCsvRules } from "@/lib/imports/csv";
import { normalizeImportRow } from "@/lib/imports/normalize-row";
import { validateImportedRuleRows } from "@/lib/validations/import";

test("normalizeImportRow reads table-order columns", () => {
  const row = normalizeImportRow({
    group: "SSH",
    name: "Allow SSH",
    action: "ALLOW",
    direction: "IN",
    interface: "eth0",
    fromAddress: "any",
    fromPort: "1024:65535",
    toAddress: "any",
    toPort: "22",
    protocol: "TCP",
    logMode: "NONE",
    ipv6: false,
  });

  assert.equal(row.group, "SSH");
  assert.equal(row.name, "Allow SSH");
  assert.equal(row.toPort, "22");
  assert.equal(row.ipv6, false);
});

test("normalizeImportRow supports legacy column aliases", () => {
  const row = normalizeImportRow({
    Action: "DENY",
    Direction: "OUT",
    From: "10.0.0.0/8",
    Port: "443",
    Group: "Web",
    Name: "Block outbound HTTPS",
  });

  assert.equal(row.action, "DENY");
  assert.equal(row.direction, "OUT");
  assert.equal(row.fromAddress, "10.0.0.0/8");
  assert.equal(row.toPort, "443");
  assert.equal(row.group, "Web");
  assert.equal(row.name, "Block outbound HTTPS");
});

test("normalizeImportRow accepts extended import fields after table columns", () => {
  const row = normalizeImportRow({
    group: "Apps",
    name: "Nginx",
    action: "ALLOW",
    appName: "Nginx Full",
    ruleComment: "web server",
    notes: "local note",
  });

  assert.equal(row.appName, "Nginx Full");
  assert.equal(row.ruleComment, "web server");
  assert.equal(row.notes, "local note");
});

test("normalizeImportRow requires explicit action and normalizes enum casing and ipv6", () => {
  assert.throws(() => normalizeImportRow({ toPort: "443" }), /action/i);

  const row = normalizeImportRow({
    action: " allow ",
    direction: " out ",
    protocol: " tcp ",
    logMode: " log_all ",
    ipv6: "YES",
    toPort: "443",
  });
  assert.equal(row.action, "ALLOW");
  assert.equal(row.direction, "OUT");
  assert.equal(row.protocol, "TCP");
  assert.equal(row.logMode, "LOG_ALL");
  assert.equal(row.ipv6, true);

  assert.equal(normalizeImportRow({ action: "ALLOW", ipv6: "TRUE" }).ipv6, true);
  assert.equal(normalizeImportRow({ action: "ALLOW", ipv6: "false" }).ipv6, false);
});

test("alignImportCoreWithRemote fills toAddress for IN, OUT, and ROUTE", () => {
  const outCore = alignImportCoreWithRemote(
    normalizeImportRow({ action: "ALLOW", direction: "OUT", toPort: "443", protocol: "TCP" }),
  );
  const routeCore = alignImportCoreWithRemote(
    normalizeImportRow({ action: "ALLOW", direction: "ROUTE", toPort: "80", protocol: "TCP" }),
  );

  assert.equal(outCore.toAddress, "any");
  assert.equal(routeCore.toAddress, "any");
});

test("validateImportedRuleRows runs UFW sanitization checks", () => {
  const invalid = normalizeImportRow({
    action: "ALLOW",
    interface: "eth0; rm -rf /",
    toPort: "22",
    protocol: "TCP",
  });
  const error = validateImportedRuleRows([invalid]);
  assert.match(error ?? "", /Row 1:/);
});

test("parseCsvRules requires an action header and skips whitespace-only lines", () => {
  assert.throws(() => parseCsvRules("port,protocol\n443,TCP\n"), /action/i);

  const rows = parseCsvRules("action,toPort,protocol\nALLOW,443,TCP\n   \nDENY,80,TCP\n");
  assert.equal(rows.length, 2);
});
