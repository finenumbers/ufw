import assert from "node:assert/strict";
import test from "node:test";

import { shouldSkipPingHost } from "@/lib/reachability/target";

test("shouldSkipPingHost skips loopback, metadata, flags, non-canonical IPv4, and unsafe IPv6", () => {
  assert.equal(shouldSkipPingHost("127.0.0.1"), true);
  assert.equal(shouldSkipPingHost("169.254.169.254"), true);
  assert.equal(shouldSkipPingHost("localhost"), true);
  assert.equal(shouldSkipPingHost("localhost."), true);
  assert.equal(shouldSkipPingHost("bad host"), true);
  assert.equal(shouldSkipPingHost("-c"), true);
  assert.equal(shouldSkipPingHost("bad-.example.com"), true);
  assert.equal(shouldSkipPingHost("0177.0.0.1"), true);
  assert.equal(shouldSkipPingHost("127.1"), true);
  assert.equal(shouldSkipPingHost("2130706433"), true);
  assert.equal(shouldSkipPingHost("::"), true);
  assert.equal(shouldSkipPingHost("::1"), true);
  assert.equal(shouldSkipPingHost("::ffff:7f00:1"), true);
  assert.equal(shouldSkipPingHost("::ffff:a9fe:a9fe"), true);
  assert.equal(shouldSkipPingHost("fe80::1"), true);
  assert.equal(shouldSkipPingHost("febf::1"), true);
  assert.equal(shouldSkipPingHost("64:ff9b::169.254.169.254"), true);
  assert.equal(shouldSkipPingHost("100::1"), true);
});

test("shouldSkipPingHost pings ordinary names and private addresses", () => {
  assert.equal(shouldSkipPingHost("poland.gate.finenumbers.com"), false);
  assert.equal(shouldSkipPingHost("10.0.0.1"), false);
  assert.equal(shouldSkipPingHost("100.64.1.1"), false);
  assert.equal(shouldSkipPingHost("8.8.8.8"), false);
  assert.equal(shouldSkipPingHost("2001:4860:4860::8888"), false);
});
