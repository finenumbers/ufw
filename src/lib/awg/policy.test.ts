import assert from "node:assert/strict";
import test from "node:test";

import {
  assertAwgConnectAllowed,
  awgDestinationBlockReason,
  canonicalIpv4,
  ipv4CoveredByAllowedIps,
  ipv4InCidr,
  isIpv4,
  routeDevice,
  validateAwgHost,
} from "@/lib/awg/policy";
import { validateSshHost } from "@/lib/validations/ssh-host";

test("direct SSH policy still rejects private addresses", () => {
  assert.equal(validateSshHost("10.8.1.5"), "Host IP is not allowed");
});

test("AWG IPv4 parsing strictly rejects octal, leading zeros, shorthand, and integer forms", () => {
  assert.equal(isIpv4("10.8.1.5"), true);
  assert.equal(isIpv4("0.0.0.0"), true);
  assert.equal(isIpv4("012.0.0.1"), false);
  assert.equal(isIpv4("05.39.250.149"), false);
  assert.equal(isIpv4("0177.0.0.1"), false);
  assert.equal(isIpv4("127.1"), false);
  assert.equal(isIpv4("2852039166"), false);

  assert.equal(canonicalIpv4("10.8.1.5"), "10.8.1.5");
  assert.equal(canonicalIpv4("012.0.0.1"), null);
  assert.equal(canonicalIpv4("05.39.250.149"), null);

  assert.equal(ipv4InCidr("10.8.1.5", "10.8.1.0/24"), true);
  assert.equal(ipv4InCidr("010.8.1.5", "10.8.1.0/24"), false);
  assert.equal(ipv4InCidr("10.8.1.5", "10.8.1.0/024"), false);
});

test("AWG host policy allows a VPN address and rejects metadata, octal, endpoint, and container nets", () => {
  assert.equal(validateAwgHost("10.8.1.5"), null);
  assert.equal(validateAwgHost("100.64.0.5"), null);
  assert.equal(validateAwgHost("node-1.vpn.example.com"), null);

  assert.match(validateAwgHost("169.254.169.254") ?? "", /not allowed/);
  assert.match(validateAwgHost("2001:db8::1") ?? "", /IPv4/);
  assert.match(validateAwgHost("012.0.0.1") ?? "", /IPv4/);
  assert.match(validateAwgHost("0177.0.0.1") ?? "", /IPv4/);
  assert.match(validateAwgHost("127.1") ?? "", /IPv4/);
  assert.match(validateAwgHost("2852039166") ?? "", /IPv4/);
  assert.match(validateAwgHost("localhost.") ?? "", /not allowed/);
  assert.match(validateAwgHost("host.docker.internal.") ?? "", /not allowed/);
  assert.match(validateAwgHost("printer.local.") ?? "", /not allowed/);

  assert.match(
    awgDestinationBlockReason("203.0.113.8", { endpointIp: "203.0.113.8" }) ?? "",
    /endpoint/,
  );
  assert.match(
    awgDestinationBlockReason("203.0.113.9", {
      endpointIps: ["203.0.113.8", "203.0.113.9"],
    }) ?? "",
    /endpoint/,
  );
  assert.match(
    awgDestinationBlockReason("05.39.250.149", { endpointIp: "5.39.250.149" }) ?? "",
    /IPv4/,
  );
  assert.match(
    awgDestinationBlockReason("10.8.1.2", { tunnelAddress: "10.8.1.2" }) ?? "",
    /not allowed/,
  );
  assert.match(
    awgDestinationBlockReason("172.18.0.4", { containerCidrs: ["172.18.0.0/16"] }) ?? "",
    /container network/,
  );
});

test("AllowedIPs coverage does not treat the system default route as permission to dial directly", () => {
  assert.equal(ipv4CoveredByAllowedIps("10.8.1.9", "0.0.0.0/0, ::/0"), true);
  assert.equal(ipv4CoveredByAllowedIps("203.0.113.9", "10.8.1.0/24"), false);
  assert.equal(ipv4CoveredByAllowedIps("10.8.1.9", "10.8.1.0/24"), true);
  assert.equal(ipv4CoveredByAllowedIps("010.8.1.9", "10.8.1.0/24"), false);
});

test("connection is refused unless the installed route uses awg0", () => {
  assert.equal(routeDevice("10.8.1.5 via 172.18.0.1 dev eth0 src 172.18.0.2"), "eth0");
  assert.throws(
    () => assertAwgConnectAllowed(true, "10.8.1.5 via 172.18.0.1 dev eth0 src 172.18.0.2"),
    /outside AmneziaWG/,
  );
  assert.throws(() => assertAwgConnectAllowed(false, "10.8.1.5 dev awg0 src 10.8.1.2"), /down/);
  assert.doesNotThrow(() =>
    assertAwgConnectAllowed(true, "10.8.1.5 dev awg0 src 10.8.1.2 uid 0"),
  );
});
