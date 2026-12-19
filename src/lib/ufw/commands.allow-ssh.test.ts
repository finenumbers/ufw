import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAllowSshCommand,
  buildUfwAddCommand,
  buildUfwInsertCommand,
  UfwRuleValidationError,
  validateRuleCoreForUfw,
  validateSshAccessPreserved,
} from "@/lib/ufw/commands";
import { computeFingerprint } from "@/lib/ufw/fingerprint";
import type { RuleCore, UnifiedRuleRow } from "@/types/rule";

function makeRow(core: Partial<RuleCore>, sortOrder = 0): UnifiedRuleRow {
  const fullCore: RuleCore = {
    action: "ALLOW",
    direction: "IN",
    interface: null,
    protocol: "TCP",
    fromAddress: "any",
    fromPort: null,
    toAddress: "any",
    toPort: "22",
    appName: null,
    logMode: "NONE",
    ruleComment: null,
    ipv6: false,
    ...core,
  };
  return {
    clientRowId: `row-${sortOrder}`,
    fingerprint: computeFingerprint(fullCore),
    sortOrder,
    core: fullCore,
    ui: {},
    originState: "DRAFT_ONLY",
    sources: { remote: false, local: false, draft: true },
  };
}

test("buildAllowSshCommand uses explicit tcp port", () => {
  assert.equal(buildAllowSshCommand(22), "ufw allow 22/tcp");
  assert.equal(buildAllowSshCommand(2222), "ufw allow 2222/tcp");
});

test("buildUfwInsertCommand inserts at 1-based position for regular and route rules", () => {
  const regular = buildUfwInsertCommand(2, makeRow({ toPort: "443", logMode: "LOG" }).core);
  assert.equal(regular, "ufw insert 2 allow in log from 0.0.0.0/0 to 0.0.0.0/0 port 443 proto tcp");

  const routed = buildUfwInsertCommand(
    1,
    makeRow({ direction: "ROUTE", fromAddress: "10.0.0.0/8", toPort: "80" }).core,
  );
  assert.equal(routed, "ufw route insert 1 allow from 10.0.0.0/8 to 0.0.0.0/0 port 80 proto tcp");
});

test("validateRuleCoreForUfw enforces port bounds, ranges, protocol requirement, and ROUTE interface", () => {
  assert.match(validateRuleCoreForUfw(makeRow({ toPort: "0" }).core) ?? "", /between 1 and 65535/);
  assert.match(
    validateRuleCoreForUfw(makeRow({ toPort: "65536" }).core) ?? "",
    /between 1 and 65535/,
  );
  assert.match(
    validateRuleCoreForUfw(makeRow({ toPort: "8010:8000" }).core) ?? "",
    /start < end/,
  );
  assert.match(
    validateRuleCoreForUfw(makeRow({ toPort: "8000:8010", protocol: "ANY" }).core) ?? "",
    /require protocol TCP or UDP/,
  );
  assert.match(
    validateRuleCoreForUfw(makeRow({ toPort: "80,443", protocol: null }).core) ?? "",
    /require protocol TCP or UDP/,
  );
  assert.match(
    validateRuleCoreForUfw(makeRow({ direction: "ROUTE", interface: "eth0" }).core) ?? "",
    /ROUTE rules with a single interface/,
  );

  assert.throws(
    () => buildUfwAddCommand(makeRow({ fromAddress: "deadbeef" }).core),
    UfwRuleValidationError,
  );
  assert.throws(
    () => buildUfwAddCommand(makeRow({ fromAddress: "10.0.0.0/33" }).core),
    UfwRuleValidationError,
  );
  assert.throws(
    () => buildUfwAddCommand(makeRow({ fromAddress: "2001:db8::/129", ipv6: true }).core),
    UfwRuleValidationError,
  );
});

test("validateSshAccessPreserved detects SSH lockout and allows valid SSH rules", () => {
  assert.equal(validateSshAccessPreserved([makeRow({ toPort: "22" })], 22), null);
  assert.equal(validateSshAccessPreserved([makeRow({ toPort: "20:25" })], 22), null);
  assert.equal(
    validateSshAccessPreserved([makeRow({ toPort: null, appName: "OpenSSH" })], 22),
    null,
  );
  assert.equal(
    validateSshAccessPreserved([makeRow({ toPort: null, fromAddress: "203.0.113.10" })], 2222),
    null,
  );
  assert.equal(
    validateSshAccessPreserved([makeRow({ action: "LIMIT", toPort: "2222" })], 2222),
    null,
  );

  assert.match(
    validateSshAccessPreserved([makeRow({ toPort: "80" })], 22) ?? "",
    /SSH access on port 22\/tcp would be removed/,
  );
  assert.match(
    validateSshAccessPreserved(
      [
        makeRow({ action: "DENY", toPort: "22" }, 0),
        makeRow({ action: "ALLOW", toPort: "22" }, 1),
      ],
      22,
    ) ?? "",
    /blocked by an earlier DENY rule/,
  );
});

test("computeFingerprint canonicalizes direction, any addresses, /32, IPv6, and keeps interface case-sensitive", () => {
  const a = computeFingerprint(
    makeRow({
      direction: null,
      fromAddress: "0.0.0.0/0",
      toAddress: null,
      toPort: "22",
    }).core,
  );
  const b = computeFingerprint(
    makeRow({
      direction: "IN",
      fromAddress: "any",
      toAddress: "anywhere",
      toPort: "22",
    }).core,
  );
  assert.equal(a, b);

  const v4a = computeFingerprint(makeRow({ fromAddress: "192.168.1.5/32" }).core);
  const v4b = computeFingerprint(makeRow({ fromAddress: "192.168.1.5" }).core);
  assert.equal(v4a, v4b);

  const v6a = computeFingerprint(
    makeRow({ fromAddress: "2001:0db8:0000:0000:0000:0000:0000:0001/128", ipv6: true }).core,
  );
  const v6b = computeFingerprint(makeRow({ fromAddress: "2001:db8::1", ipv6: true }).core);
  assert.equal(v6a, v6b);

  const ifaceLower = computeFingerprint(makeRow({ interface: "eth0" }).core);
  const ifaceUpper = computeFingerprint(makeRow({ interface: "ETH0" }).core);
  assert.notEqual(ifaceLower, ifaceUpper);
});
