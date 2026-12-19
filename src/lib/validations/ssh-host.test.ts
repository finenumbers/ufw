import assert from "node:assert/strict";
import test from "node:test";

import {
  isAcceptableDockerHostGateway,
  validateResolvedIp,
  validateSshHost,
  type SshTargetPolicy,
} from "@/lib/validations/ssh-host";

test("validateSshHost blocks private and metadata addresses", () => {
  assert.equal(validateSshHost("127.0.0.1"), "Host IP is not allowed");
  assert.equal(validateSshHost("10.0.0.5"), "Host IP is not allowed");
  assert.equal(validateSshHost("192.168.1.10"), "Host IP is not allowed");
  assert.equal(validateSshHost("169.254.169.254"), "Host IP is not allowed");
  assert.equal(validateSshHost("localhost"), "Host is not allowed");
});

test("validateSshHost allows public hostnames and IPs", () => {
  assert.equal(validateSshHost("8.8.8.8"), null);
  assert.equal(validateSshHost("server.example.com"), null);
});

test("validateSshHost blocks IPv4-mapped private addresses", () => {
  assert.equal(validateSshHost("::ffff:127.0.0.1"), "Host IP is not allowed");
  assert.equal(validateSshHost("::ffff:10.0.0.5"), "Host IP is not allowed");
  assert.equal(validateSshHost("::ffff:169.254.169.254"), "Host IP is not allowed");
});

test("validateSshHost allows public IPv4-mapped addresses", () => {
  assert.equal(validateSshHost("::ffff:8.8.8.8"), null);
});

test("validateResolvedIp blocks private and metadata addresses", () => {
  assert.equal(validateResolvedIp("127.0.0.1"), "Resolved IP is not allowed");
  assert.equal(validateResolvedIp("10.0.0.5"), "Resolved IP is not allowed");
  assert.equal(validateResolvedIp("169.254.169.254"), "Resolved IP is not allowed");
});

test("validateResolvedIp allows public addresses", () => {
  assert.equal(validateResolvedIp("8.8.8.8"), null);
});

test("validateSshHost honors an explicit CIDR allowlist", () => {
  const policy: SshTargetPolicy = { allowDockerHost: false, allowedCidrs: ["10.0.0.0/8"] };
  assert.equal(validateSshHost("10.0.0.5", policy), null);
  assert.equal(validateSshHost("192.168.1.10", policy), "Host IP is not allowed");
  assert.equal(validateResolvedIp("10.0.0.5", policy), null);
});

test("validateSshHost blocks the docker host alias unless policy allows it", () => {
  assert.equal(validateSshHost("host.docker.internal"), "Host is not allowed");
  assert.equal(validateSshHost("metadata.google.internal"), "Host is not allowed");
  assert.equal(validateSshHost("172.17.0.1", { allowDockerHost: true, allowedCidrs: [] }), "Host IP is not allowed");

  const allowed: SshTargetPolicy = { allowDockerHost: true, allowedCidrs: [] };
  assert.equal(validateSshHost("host.docker.internal", allowed), null);
  assert.equal(validateSshHost("HOST.DOCKER.INTERNAL", allowed), null);
  assert.equal(validateSshHost("evil.internal", allowed), "Host is not allowed");
  assert.equal(validateSshHost("127.0.0.1", allowed), "Host IP is not allowed");
});

test("isAcceptableDockerHostGateway accepts RFC1918 and rejects loopback and public addresses", () => {
  assert.equal(isAcceptableDockerHostGateway("172.17.0.1"), true);
  assert.equal(isAcceptableDockerHostGateway("10.0.0.1"), true);
  assert.equal(isAcceptableDockerHostGateway("192.168.1.1"), true);
  assert.equal(isAcceptableDockerHostGateway("127.0.0.1"), false);
  assert.equal(isAcceptableDockerHostGateway("169.254.169.254"), false);
  assert.equal(isAcceptableDockerHostGateway("100.64.0.1"), false);
  assert.equal(isAcceptableDockerHostGateway("8.8.8.8"), false);
});

test("validateResolvedIp still blocks gateway literals when the docker host alias is allowed", () => {
  const allowed: SshTargetPolicy = { allowDockerHost: true, allowedCidrs: [] };
  assert.equal(validateResolvedIp("172.17.0.1", allowed), "Resolved IP is not allowed");
});

test("validateSshHost blocks octal, shorthand, integer, hex, multicast, and reserved IPv4", () => {
  assert.equal(validateSshHost("012.0.0.1"), "Host IP is not allowed");
  assert.equal(validateSshHost("0177.0.0.1"), "Host IP is not allowed");
  assert.equal(validateSshHost("127.1"), "Host IP is not allowed");
  assert.equal(validateSshHost("10.1"), "Host IP is not allowed");
  assert.equal(validateSshHost("2852039166"), "Host IP is not allowed");
  assert.equal(validateSshHost("0x7f000001"), "Host IP is not allowed");
  assert.equal(validateSshHost("127.0.0.1."), "Host IP is not allowed");
  assert.equal(validateSshHost("224.0.0.1"), "Host IP is not allowed");
  assert.equal(validateSshHost("240.0.0.1"), "Host IP is not allowed");
  assert.equal(validateSshHost("255.255.255.255"), "Host IP is not allowed");
});

test("validateSshHost and validateResolvedIp enforce full 128-bit IPv6 policy", () => {
  const blocked = [
    "::",
    "::1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:7f00:1",
    "::127.0.0.1",
    "fe80::1",
    "febf::1",
    "fc00::1",
    "fd12::1",
    "ff02::1",
    "64:ff9b::169.254.169.254",
    "100::1",
  ];

  for (const addr of blocked) {
    assert.equal(validateSshHost(addr), "Host IP is not allowed", `host ${addr}`);
    assert.equal(validateResolvedIp(addr), "Resolved IP is not allowed", `resolved ${addr}`);
  }

  assert.equal(validateSshHost("fe80::1%eth0"), "Host IP is not valid");
  assert.equal(validateSshHost("1::2::3"), "Host IP is not valid");
  assert.equal(validateSshHost("2001:4860:4860::8888"), null);
  assert.equal(validateResolvedIp("2001:4860:4860::8888"), null);

  const policy: SshTargetPolicy = { allowDockerHost: false, allowedCidrs: ["10.0.0.0/8"] };
  assert.equal(validateSshHost("::ffff:a00:5", policy), null);
  assert.equal(validateResolvedIp("::ffff:a00:5", policy), null);
});

test("validateSshHost blocks trailing-dot local names and malformed hostnames", () => {
  assert.equal(validateSshHost("localhost."), "Host is not allowed");
  assert.equal(validateSshHost("metadata.google.internal."), "Host is not allowed");
  assert.equal(validateSshHost("printer.local."), "Host is not allowed");
  assert.equal(validateSshHost("db.internal."), "Host is not allowed");
  assert.equal(validateSshHost("-bad.example.com"), "Host contains invalid characters");
  assert.equal(validateSshHost("bad-.example.com"), "Host contains invalid characters");
  assert.equal(validateSshHost("a..b.example.com"), "Host contains invalid characters");
  assert.equal(validateSshHost("server.example.com."), null);
});
