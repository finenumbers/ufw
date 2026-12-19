import assert from "node:assert/strict";
import test from "node:test";

import { buildCoverageMap, computeUfwCoverage } from "@/lib/port-scan/coverage";
import { parseNaabuJsonOutput } from "@/lib/port-scan/naabu-parser";
import { mergeDiscoveryAndEnrichment, summarizeFindings } from "@/lib/port-scan/normalize";
import { parseNmapXmlOutput } from "@/lib/port-scan/nmap-parser";

test("parseNaabuJsonOutput extracts unique open ports", () => {
  const output = [
    '{"host":"10.0.0.1","ip":"10.0.0.1","port":22,"protocol":"tcp"}',
    '{"host":"10.0.0.1","ip":"10.0.0.1","port":22,"protocol":"tcp"}',
    '{"host":"10.0.0.1","ip":"10.0.0.1","port":443,"protocol":"tcp"}',
  ].join("\n");

  const rows = parseNaabuJsonOutput(output);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.port), [22, 443]);
});

test("parseNmapXmlOutput extracts service metadata", () => {
  const xml = `<?xml version="1.0"?>
<nmaprun>
  <host>
    <ports>
      <port protocol="tcp" portid="443">
        <state state="open" />
        <service name="https" product="nginx" version="1.24.0" extrainfo="Ubuntu" />
        <cpe>cpe:/a:nginx:nginx:1.24.0</cpe>
      </port>
    </ports>
  </host>
</nmaprun>`;

  const rows = parseNmapXmlOutput(xml);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.serviceName, "https");
  assert.equal(rows[0]?.product, "nginx");
  assert.equal(rows[0]?.version, "1.24.0");
});

test("computeUfwCoverage requires inbound allow from any for external scan", () => {
  const rules = [
    {
      action: "ALLOW" as const,
      direction: "IN" as const,
      protocol: "TCP" as const,
      fromAddress: "any",
      toPort: "22",
      fromPort: null,
    },
  ];

  assert.equal(computeUfwCoverage(22, "tcp", rules, { ufwActive: true }), "ALLOWED");
  assert.equal(computeUfwCoverage(8080, "tcp", rules, { ufwActive: true }), "NOT_IN_UFW");
});

test("computeUfwCoverage ignores whitelist-only allow rules for external scan", () => {
  const rules = [
    {
      action: "ALLOW" as const,
      direction: "IN" as const,
      protocol: "TCP" as const,
      fromAddress: "5.227.161.160/27",
      toPort: null,
      fromPort: null,
    },
    {
      action: "ALLOW" as const,
      direction: "IN" as const,
      protocol: "TCP" as const,
      fromAddress: "any",
      toPort: "80",
      fromPort: null,
    },
  ];

  assert.equal(computeUfwCoverage(80, "tcp", rules, { ufwActive: true }), "ALLOWED");
  assert.equal(computeUfwCoverage(22, "tcp", rules, { ufwActive: true }), "NOT_IN_UFW");
  assert.equal(computeUfwCoverage(3306, "tcp", rules, { ufwActive: true }), "NOT_IN_UFW");
});

test("computeUfwCoverage ignores outbound rules", () => {
  const rules = [
    {
      action: "ALLOW" as const,
      direction: "OUT" as const,
      protocol: "TCP" as const,
      fromAddress: "any",
      toPort: "443",
      fromPort: null,
    },
  ];

  assert.equal(computeUfwCoverage(443, "tcp", rules, { ufwActive: true }), "NOT_IN_UFW");
});

test("mergeDiscoveryAndEnrichment combines naabu and nmap rows", () => {
  const discovery = parseNaabuJsonOutput('{"host":"1.1.1.1","port":443,"protocol":"tcp"}');
  const enrichment = parseNmapXmlOutput(`<nmaprun><host><ports><port protocol="tcp" portid="443"><state state="open"/><service name="https" product="nginx"/></port></ports></host></nmaprun>`);
  const coverage = buildCoverageMap([{ port: 443, protocol: "tcp" }], [
    {
      action: "ALLOW",
      direction: "IN",
      protocol: "TCP",
      fromAddress: "any",
      toPort: "443",
      fromPort: null,
    },
  ], { ufwActive: true });

  const merged = mergeDiscoveryAndEnrichment(discovery, enrichment, coverage);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.serviceName, "https");
  assert.equal(merged[0]?.ufwCoverage, "ALLOWED");
  assert.equal(summarizeFindings(merged).openCount, 1);
});

test("parseNmapXmlOutput ignores <ports> wrapper, distinguishes hostname from name, and unescapes XML entities", () => {
  const xml = `<?xml version="1.0"?>
<nmaprun>
  <host>
    <ports>
      <extraports state="closed" count="65534" />
      <port protocol="tcp" portid="8443">
        <state state="open" />
        <service hostname="edge.example.com" name="http-alt" product="Apache &amp; Proxy" version="2.4" extrainfo="&quot;TLS&quot; &lt;v1.3&gt;" />
        <cpe>cpe:/a:apache:http_server:2.4</cpe>
      </port>
    </ports>
  </host>
</nmaprun>`;

  const rows = parseNmapXmlOutput(xml);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.port, 8443);
  assert.equal(rows[0]?.serviceName, "http-alt");
  assert.equal(rows[0]?.product, "Apache & Proxy");
  assert.equal(rows[0]?.banner, '"TLS" <v1.3>');
});

test("computeUfwCoverage handles comma+range ports, appName, interface, IP family, and first-match-wins", () => {
  const rules = [
    {
      action: "ALLOW" as const,
      direction: "IN" as const,
      protocol: null,
      fromAddress: "any",
      toPort: null,
      fromPort: null,
      appName: "OpenSSH",
      ipv6: false,
      sortOrder: 0,
    },
    {
      action: "ALLOW" as const,
      direction: "IN" as const,
      interface: "docker0",
      protocol: "TCP" as const,
      fromAddress: "any",
      toPort: "5432",
      fromPort: null,
      ipv6: false,
      sortOrder: 1,
    },
    {
      action: "DENY" as const,
      direction: "IN" as const,
      protocol: "TCP" as const,
      fromAddress: "any",
      toPort: "80,8000:8080",
      fromPort: null,
      ipv6: false,
      sortOrder: 2,
    },
    {
      action: "ALLOW" as const,
      direction: "IN" as const,
      protocol: "TCP" as const,
      fromAddress: "any",
      toPort: "80",
      fromPort: null,
      ipv6: false,
      sortOrder: 3,
    },
    {
      action: "ALLOW" as const,
      direction: "IN" as const,
      protocol: "TCP" as const,
      fromAddress: "any",
      toPort: "9000",
      fromPort: null,
      ipv6: true,
      sortOrder: 4,
    },
  ];

  // OpenSSH app profile without explicit toPort must NOT match arbitrary ports like 3306
  assert.equal(computeUfwCoverage(3306, "tcp", rules, { ufwActive: true }), "NOT_IN_UFW");
  // Interface-scoped rule (docker0) must NOT be treated as globally allowed
  assert.equal(computeUfwCoverage(5432, "tcp", rules, { ufwActive: true }), "NOT_IN_UFW");
  // DENY 80,8000:8080 appears before ALLOW 80 (first-match-wins) and does not match 443
  assert.equal(computeUfwCoverage(80, "tcp", rules, { ufwActive: true }), "DENIED");
  assert.equal(computeUfwCoverage(8050, "tcp", rules, { ufwActive: true }), "DENIED");
  assert.equal(computeUfwCoverage(443, "tcp", rules, { ufwActive: true }), "NOT_IN_UFW");
  // IPv6-only rule does not cover IPv4 scan, but covers IPv6 scan
  assert.equal(computeUfwCoverage(9000, "tcp", rules, { ufwActive: true, targetIpv6: false }), "NOT_IN_UFW");
  assert.equal(computeUfwCoverage(9000, "tcp", rules, { ufwActive: true, targetIpv6: true }), "ALLOWED");
});
