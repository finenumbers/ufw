import assert from "node:assert/strict";
import test from "node:test";

import { parseAmneziaWgConf } from "@/lib/awg/parse-conf";

const SAMPLE = `
[Interface]
PrivateKey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
Address = 10.8.1.2/24
DNS = 1.1.1.1
MTU = 1420
Jc = 4
PostUp = iptables -A FORWARD -j ACCEPT
PostUp = iptables -A OUTPUT -j ACCEPT
Table = auto

[Peer]
PublicKey = BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = vpn.example.com:51820
PersistentKeepalive = 25
`;

test("parseAmneziaWgConf keeps obfuscation and drops routes, DNS, and scripts", () => {
  const parsed = parseAmneziaWgConf(`\uFEFF${SAMPLE.replace(/\n/g, "\r\n")}`);
  assert.equal(parsed.address, "10.8.1.2");
  assert.equal(parsed.mtu, 1420);
  assert.equal(parsed.endpointHost, "vpn.example.com");
  assert.equal(parsed.endpointPort, 51820);
  assert.equal(parsed.allowedIps, "0.0.0.0/0, ::/0");
  assert.equal(parsed.keepalive, 25);
  assert.match(parsed.setconf, /Jc = 4/);
  assert.doesNotMatch(parsed.setconf, /DNS|PostUp|Table|Address/);
});

test("parseAmneziaWgConf defaults MTU and keepalive", () => {
  const parsed = parseAmneziaWgConf(`
[Interface]
PrivateKey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
Address = 10.8.1.2/32
[Peer]
PublicKey = BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=
AllowedIPs = 10.8.1.0/24
Endpoint = 203.0.113.10:4433
`);
  assert.equal(parsed.mtu, 1280);
  assert.equal(parsed.keepalive, 25);
  assert.match(parsed.setconf, /PersistentKeepalive = 25/);
});

test("parseAmneziaWgConf accumulates multiple AllowedIPs and supports case-insensitive keys and off keepalive", () => {
  const parsed = parseAmneziaWgConf(`
[interface]
privatekey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
address = 10.8.1.2/24, fd00::2/64
listenport = 51820
jc = 3

[peer]
publickey = BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=
allowedips = 10.8.1.0/24
AllowedIPs = 10.9.0.0/16, ::/0
endpoint = vpn.example.com:51820
persistentkeepalive = OFF
`);
  assert.equal(parsed.address, "10.8.1.2");
  assert.equal(parsed.allowedIps, "10.8.1.0/24, 10.9.0.0/16, ::/0");
  assert.equal(parsed.keepalive, 0);
  assert.match(parsed.setconf, /PrivateKey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=/);
  assert.match(parsed.setconf, /ListenPort = 51820/);
  assert.match(parsed.setconf, /Jc = 3/);
  assert.match(parsed.setconf, /AllowedIPs = 10\.8\.1\.0\/24, 10\.9\.0\.0\/16, ::\/0/);
  assert.match(parsed.setconf, /PersistentKeepalive = 0/);
});

test("parseAmneziaWgConf validates PersistentKeepalive ranges, ListenPort, Address, and AllowedIPs CIDRs", () => {
  const validRange = parseAmneziaWgConf(`
[Interface]
PrivateKey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
Address = 10.8.1.2/32
[Peer]
PublicKey = BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=
AllowedIPs = 10.8.1.0/24
Endpoint = 203.0.113.10:4433
PersistentKeepalive = 15-30
`);
  assert.equal(validRange.keepalive, 15);
  assert.match(validRange.setconf, /PersistentKeepalive = 15-30/);

  // Inverted range
  assert.throws(
    () =>
      parseAmneziaWgConf(
        SAMPLE.replace("PersistentKeepalive = 25", "PersistentKeepalive = 30-15"),
      ),
    /PersistentKeepalive/,
  );
  // Out-of-bounds upper bound
  assert.throws(
    () =>
      parseAmneziaWgConf(
        SAMPLE.replace("PersistentKeepalive = 25", "PersistentKeepalive = 10-70000"),
      ),
    /PersistentKeepalive/,
  );
  // Privileged ListenPort
  assert.throws(
    () =>
      parseAmneziaWgConf(
        SAMPLE.replace("Jc = 4", "ListenPort = 80"),
      ),
    /ListenPort/,
  );
  // Reserved / loopback Address
  assert.throws(
    () => parseAmneziaWgConf(SAMPLE.replace("Address = 10.8.1.2/24", "Address = 127.0.0.1/32")),
    /not allowed/,
  );
  // Octal Address
  assert.throws(
    () => parseAmneziaWgConf(SAMPLE.replace("Address = 10.8.1.2/24", "Address = 010.8.1.2/24")),
    /IPv4/,
  );
  // Invalid AllowedIPs CIDR
  assert.throws(
    () =>
      parseAmneziaWgConf(SAMPLE.replace("AllowedIPs = 0.0.0.0/0, ::/0", "AllowedIPs = 10.8.0.0/33")),
    /AllowedIPs/,
  );
  assert.throws(
    () =>
      parseAmneziaWgConf(SAMPLE.replace("AllowedIPs = 0.0.0.0/0, ::/0", "AllowedIPs = not-a-cidr")),
    /AllowedIPs/,
  );
});

test("parseAmneziaWgConf rejects duplicate single-valued keys", () => {
  assert.throws(
    () =>
      parseAmneziaWgConf(
        SAMPLE.replace("Jc = 4", "Jc = 4\njc = 5"),
      ),
    /Duplicate AmneziaWG field: Jc/,
  );
  assert.throws(
    () =>
      parseAmneziaWgConf(
        SAMPLE.replace(
          "Endpoint = vpn.example.com:51820",
          "Endpoint = vpn.example.com:51820\nendpoint = other.example.com:51820",
        ),
      ),
    /Duplicate AmneziaWG field: Endpoint/,
  );
});

test("parseAmneziaWgConf redacts malformed lines and never leaks raw secret values in errors", () => {
  const secret = "SUPER_SECRET_PRIVATE_KEY_MATERIAL_9876543210=";
  assert.throws(
    () =>
      parseAmneziaWgConf(`
[Interface]
PrivateKey ${secret}
Address = 10.8.1.2/32
[Peer]
PublicKey = BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=
AllowedIPs = 0.0.0.0/0
Endpoint = 203.0.113.10:51820
`),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, new RegExp(secret));
      return /Invalid AmneziaWG config line/.test(error.message);
    },
  );
});

test("parseAmneziaWgConf rejects a second peer, scripts as unknown fields, and backups", () => {
  assert.throws(() => parseAmneziaWgConf(`${SAMPLE}\n[Peer]\nPublicKey = C=\n`), /one peer/);
  assert.throws(
    () =>
      parseAmneziaWgConf(`
[Interface]
PrivateKey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
Address = 10.8.1.2/32
Foo = 1
[Peer]
PublicKey = BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=
AllowedIPs = 0.0.0.0/0
Endpoint = 203.0.113.10:51820
`),
    /Unsupported AmneziaWG field: Foo/,
  );
  assert.throws(() => parseAmneziaWgConf('{"containers":[]}'), /backup/);
  assert.throws(() => parseAmneziaWgConf("x".repeat(70_000)), /too large/);
});
