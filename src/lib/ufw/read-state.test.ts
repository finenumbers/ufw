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
