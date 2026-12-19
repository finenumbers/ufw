import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeServerPathSegment,
  formatServerEndpoint,
  getServerPath,
  isServerPathActive,
} from "@/lib/server-path";

test("getServerPath and isServerPathActive route by Server.id", () => {
  assert.equal(getServerPath("clx123abc"), "/servers/clx123abc");
  assert.equal(getServerPath("clx123abc", "/edit"), "/servers/clx123abc/edit");

  assert.equal(isServerPathActive("/servers/clx123abc", "clx123abc"), true);
  assert.equal(isServerPathActive("/servers/clx123abc/edit", "clx123abc"), true);
  assert.equal(isServerPathActive("/servers/clx123abc2", "clx123abc"), false);
});

test("decodeServerPathSegment handles valid and malformed URI segments without throwing", () => {
  assert.equal(decodeServerPathSegment("clx123abc"), "clx123abc");
  assert.equal(decodeServerPathSegment("2001%3Adb8%3A%3A1"), "2001:db8::1");
  assert.equal(decodeServerPathSegment("%E0%A4%A"), null);
});

test("formatServerEndpoint wraps IPv6 hosts in brackets and optionally omits port 22", () => {
  assert.equal(formatServerEndpoint("203.0.113.10", 22), "203.0.113.10:22");
  assert.equal(formatServerEndpoint("203.0.113.10", 22, { omitDefaultPort: true }), "203.0.113.10");
  assert.equal(formatServerEndpoint("203.0.113.10", 2222, { omitDefaultPort: true }), "203.0.113.10:2222");
  assert.equal(formatServerEndpoint("2001:db8::1", 22), "[2001:db8::1]:22");
  assert.equal(formatServerEndpoint("2001:db8::1", 2222, { omitDefaultPort: true }), "[2001:db8::1]:2222");
  assert.equal(formatServerEndpoint("2001:db8::1", 22, { omitDefaultPort: true }), "2001:db8::1");
});
