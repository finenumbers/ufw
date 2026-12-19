import assert from "node:assert/strict";
import test from "node:test";

import { parseUfwStatusAndRules } from "@/lib/ufw/parser";
import {
  assertUfwStatusAllowsPlan,
  classifyParsedStatus,
} from "@/lib/ufw/read-state";
import type { UfwDetectionResult } from "@/types/ufw";

test("a translated status line is unreadable", () => {
  assert.equal(
    classifyParsedStatus("Состояние: активен\n", [], true),
    "unreadable",
  );
});

test("sudo missing is unreadable even when the path check failed", () => {
  assert.equal(
    classifyParsedStatus("sudo: command not found\n", [], false),
    "unreadable",
  );
});

test("a missing ufw binary is not an unreadable status", () => {
  assert.equal(
    classifyParsedStatus("/usr/sbin/ufw: No such file or directory\n", [], false),
    "missing",
  );
});

test("active output that still contains actions but no parsed rules is unreadable", () => {
  const raw = "Status: active\n\nAnywhere ALLOW 95.163.183.223\n";
  assert.equal(classifyParsedStatus(raw, [], true), "unreadable");
  const parsed = parseUfwStatusAndRules(raw);
  assert.equal(parsed.rules.length, 1);
  assert.equal(classifyParsedStatus(raw, parsed.rules, true), "active");
});

test("an unreadable detection cannot be planned", () => {
  const detection: UfwDetectionResult = {
    installed: false,
    active: false,
    read: "unreadable",
    status: { installed: false, active: false, rawStatus: "Состояние: активен" },
    rules: [],
    interfaces: [],
  };
  assert.throws(
    () => assertUfwStatusAllowsPlan(detection),
    /UFW status could not be read: Состояние: активен/,
  );
});

test("partial numbered parse mismatch is classified as unreadable", () => {
  const raw = `Status: active

     To                         Action      From
     --                         ------      ----
[ 1] 22/tcp                     ALLOW IN    Anywhere
[ 2] unparseable garbage line
`;
  const parsed = parseUfwStatusAndRules(raw);
  assert.equal(parsed.rules.length, 1);
  assert.equal(classifyParsedStatus(raw, parsed.rules, true), "unreadable");
});

test("assertUfwStatusAllowsPlan rejects active rules without ruleNumber", () => {
  const parsed = parseUfwStatusAndRules("Status: active\n\n22/tcp ALLOW IN Anywhere\n");
  const detection: UfwDetectionResult = {
    installed: true,
    active: true,
    read: "active",
    status: { installed: true, active: true, rawStatus: "Status: active" },
    rules: parsed.rules,
    interfaces: [],
  };

  assert.throws(() => assertUfwStatusAllowsPlan(detection), /UFW_STATUS_UNREADABLE/);
});
