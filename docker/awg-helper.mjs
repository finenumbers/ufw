import { spawn } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import { StringDecoder } from "node:string_decoder";

const SOCKET_PATH = "/run/awg/helper.sock";
const STATE_PATH = "/run/awg/state.json";
const ROUTES_PATH = "/run/awg/routes";
const CONF_PATH = "/run/awg/awg0.conf";
const IFACE = "awg0";
const AWG_SOCK_PATH = `/var/run/amneziawg/${IFACE}.sock`;
const PATH_VALUE = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const MAX_RESTARTS = 3;
const MAX_IPC_BYTES = 1_000_000;
const MAX_CHILD_OUTPUT_BYTES = 2_000_000;
const IPC_SOCKET_TIMEOUT_MS = 30_000;

const CHILD_ENV = {
  PATH: PATH_VALUE,
  LC_ALL: "C",
  LANG: "C",
  WG_PROCESS_FOREGROUND: "1",
  LOG_LEVEL: "error",
};

const IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]\\d|\\d)";
const IPV4_REGEX = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`);

const INTERFACE_KEYS = new Map(
  [
    "PrivateKey",
    "ListenPort",
    "FwMark",
    "Jc",
    "Jmin",
    "Jmax",
    "S1",
    "S2",
    "S3",
    "S4",
    "H1",
    "H2",
    "H3",
    "H4",
    "I1",
    "I2",
    "I3",
    "I4",
    "I5",
    "HeaderProtectionKey",
    "ContentPaddingAddition",
    "RekeyAfterTime",
    "RekeyTimeout",
    "RejectAfterTime",
    "KeepaliveTimeout",
    "MaxHandshakeAttempts",
    "RandomTrailers",
    "DisableCookies",
  ].map((key) => [key.toLowerCase(), key]),
);

const PEER_KEYS = new Map(
  [
    "PublicKey",
    "PresharedKey",
    "AllowedIPs",
    "Endpoint",
    "PersistentKeepalive",
    "AdvancedSecurity",
  ].map((key) => [key.toLowerCase(), key]),
);

const PROTECTED_DB_IPS = new Set(
  String(process.env.AWG_DB_IPS ?? "")
    .split(",")
    .map((entry) => canonicalIpv4(entry))
    .filter(Boolean),
);

const CONFIGURED_SOCKET_GID = parseGid(process.env.AWG_SOCKET_GID);

let daemon = null;
let daemonExitPromise = null;
let daemonError = "";
let lastApply = null;
let restartCount = 0;
let stopping = false;
let lastError = "";
let restartTimer = null;
let generation = 0;
let tmpSeq = 0;
let mutationChain = Promise.resolve();

function parseGid(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const num = Number(raw);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

function resolveNodejsGid() {
  if (CONFIGURED_SOCKET_GID !== null) {
    return CONFIGURED_SOCKET_GID;
  }
  try {
    const groups = fs.readFileSync("/etc/group", "utf8");
    for (const line of groups.split("\n")) {
      const parts = line.split(":");
      if (parts[0] === "nodejs" && parts[2] !== undefined) {
        const gid = parseGid(parts[2]);
        if (gid !== null) return gid;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function enqueueMutation(fn) {
  const runTask = () => Promise.resolve().then(fn);
  const next = mutationChain.then(runTask, runTask);
  mutationChain = next.catch(() => {});
  return next;
}

function redact(text) {
  return String(text).replace(/[A-Za-z0-9+/]{32,}={0,2}/g, "[redacted]").slice(0, 400);
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${++tmpSeq}`;
  try {
    fs.writeFileSync(tmpPath, content, { mode });
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw error;
  }
}

function run(command, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: CHILD_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;

    const finish = (cb, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cb(value);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already dead
      }
      finish(reject, new Error(`${command} timed out`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      if (outBytes >= MAX_CHILD_OUTPUT_BYTES) return;
      const remaining = MAX_CHILD_OUTPUT_BYTES - outBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      outBytes += slice.length;
      stdout += outDecoder.write(slice);
    });
    child.stderr.on("data", (chunk) => {
      if (errBytes >= MAX_CHILD_OUTPUT_BYTES) return;
      const remaining = MAX_CHILD_OUTPUT_BYTES - errBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      errBytes += slice.length;
      stderr += errDecoder.write(slice);
    });
    child.on("error", (error) => {
      finish(reject, error);
    });
    child.on("close", (code) => {
      stdout += outDecoder.end();
      stderr += errDecoder.end();
      if (code === 0) {
        finish(resolve, { stdout, stderr });
        return;
      }
      finish(reject, new Error(redact(stderr || stdout || `${command} exited ${code}`)));
    });
  });
}

function isIpv4(ip) {
  return typeof ip === "string" && IPV4_REGEX.test(ip.trim());
}

function canonicalIpv4(ip) {
  const text = String(ip ?? "").trim();
  if (!IPV4_REGEX.test(text)) return null;
  return text;
}

function ipv4ToInt(ip) {
  const canonical = canonicalIpv4(ip);
  if (!canonical) return null;
  const parts = canonical.split(".").map((part) => Number(part));
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function isReservedIpv4(ip) {
  const value = ipv4ToInt(ip);
  if (value === null) return true;
  const first = value >>> 24;
  return first === 0 || first === 127 || first >= 224 || (first === 169 && ((value >>> 16) & 0xff) === 254);
}

function ipv4InCidr(ip, cidr) {
  const parts = String(cidr ?? "").trim().split("/");
  if (parts.length > 2) return false;
  const [network, prefixRaw] = parts;
  if (prefixRaw !== undefined && !/^(?:0|[1-9]\d?)$/.test(prefixRaw)) {
    return false;
  }
  const prefix = prefixRaw === undefined ? 32 : Number(prefixRaw);
  const ipInt = ipv4ToInt(ip);
  const networkInt = ipv4ToInt(network);
  if (ipInt === null || networkInt === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (networkInt & mask);
}

async function localCidrs() {
  const { stdout } = await run("ip", ["-4", "-o", "addr", "show"]);
  const cidrs = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const ifaceMatch = trimmed.match(/^\d+:\s+([^\s:@]+)/);
    if (ifaceMatch && ifaceMatch[1] === IFACE) {
      continue;
    }
    const match = trimmed.match(/\binet\s+(\d+\.\d+\.\d+\.\d+\/\d+)/);
    if (match) cidrs.push(match[1]);
  }
  return cidrs;
}

function readResolvConfIps() {
  const ips = new Set();
  try {
    const text = fs.readFileSync("/etc/resolv.conf", "utf8");
    for (const line of text.split("\n")) {
      const match = line.match(/^\s*nameserver\s+(\S+)/);
      if (!match) continue;
      const ip = canonicalIpv4(match[1]);
      if (ip) ips.add(ip);
    }
  } catch {
    // ignore unreadable resolv.conf
  }
  return ips;
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return null;
  }
}

function validRouteHost(host) {
  const text = String(host ?? "").trim();
  if (!text || text.length > 253 || /\s/.test(text)) return null;
  return text;
}

function readRouteRecords() {
  let text = "";
  try {
    text = fs.readFileSync(ROUTES_PATH, "utf8");
  } catch {
    return [];
  }
  const records = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tab = trimmed.indexOf("\t");
    const ip = canonicalIpv4(tab === -1 ? trimmed : trimmed.slice(0, tab));
    const hostText = tab === -1 ? "" : trimmed.slice(tab + 1).trim();
    if (!ip) continue;
    if (hostText && !validRouteHost(hostText)) continue;
    records.push({ ip, host: hostText });
  }
  return records;
}

function writeRouteRecords(records) {
  const lines = records.map((record) => (record.host ? `${record.ip}\t${record.host}` : record.ip));
  writeFileAtomic(ROUTES_PATH, lines.length ? `${lines.join("\n")}\n` : "", 0o600);
}

function kernelHostIps(dump) {
  if (!Array.isArray(dump)) return [];
  const ips = [];
  for (const row of dump) {
    const dst = typeof row?.dst === "string" ? row.dst : "";
    if (!dst || dst === "default" || dst.includes(":")) continue;
    const slash = dst.indexOf("/");
    const address = slash === -1 ? dst : dst.slice(0, slash);
    const prefix = slash === -1 ? null : dst.slice(slash + 1);
    if (prefix !== null && prefix !== "32") continue;
    const ip = canonicalIpv4(address);
    if (ip) ips.push(ip);
  }
  return [...new Set(ips)];
}

async function readKernelDump() {
  const { stdout } = await run("ip", ["-json", "route", "show", "dev", IFACE]);
  const dump = JSON.parse(stdout || "[]");
  if (!Array.isArray(dump)) throw new Error("AmneziaWG route list failed");
  return dump;
}

async function readAwgDumpPeer() {
  const { stdout } = await run("awg", ["show", IFACE, "dump"]);
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    return null;
  }
  const cols = lines[1].split("\t");
  const endpointRaw = cols[2] ?? "";
  let endpointIp = null;
  if (endpointRaw && endpointRaw !== "(none)") {
    const colon = endpointRaw.lastIndexOf(":");
    if (colon > 0) {
      endpointIp = canonicalIpv4(endpointRaw.slice(0, colon));
    }
  }
  const handshake = Number(cols[4] ?? 0);
  const rx = Number(cols[5] ?? 0);
  const tx = Number(cols[6] ?? 0);
  return {
    endpointIp,
    latestHandshake: Number.isFinite(handshake) && handshake > 0 ? handshake : null,
    rx: Number.isFinite(rx) ? rx : 0,
    tx: Number.isFinite(tx) ? tx : 0,
  };
}

async function collectBlockedEndpointIps(state) {
  const blocked = new Set();
  if (!state?.endpointHost) {
    throw new Error("AmneziaWG is down");
  }
  const host = String(state.endpointHost).trim();
  const literal = canonicalIpv4(host);
  if (literal) {
    blocked.add(literal);
  } else {
    const looked = await dns.lookup(host, { family: 4, all: true });
    for (const entry of looked) {
      const ip = canonicalIpv4(entry.address);
      if (ip) blocked.add(ip);
    }
  }
  try {
    const peer = await readAwgDumpPeer();
    if (peer?.endpointIp) {
      blocked.add(peer.endpointIp);
    }
  } catch {
    // tunnel might be starting; static/DNS endpoint IPs still checked
  }
  return blocked;
}

async function assertTunnelAddressAllowed(address) {
  const canonical = canonicalIpv4(address);
  if (!canonical || isReservedIpv4(canonical)) {
    throw new Error("AmneziaWG address is not allowed");
  }
  if (PROTECTED_DB_IPS.has(canonical) || readResolvConfIps().has(canonical)) {
    throw new Error("AmneziaWG address is not allowed");
  }
  for (const cidr of await localCidrs()) {
    if (ipv4InCidr(canonical, cidr)) {
      throw new Error("AmneziaWG address is inside the container network");
    }
  }
  return canonical;
}

async function assertRouteAllowed(ip) {
  const target = canonicalIpv4(ip);
  if (!target) {
    throw new Error("Only IPv4 host routes are allowed");
  }
  if (isReservedIpv4(target)) {
    throw new Error("Resolved IP is not allowed");
  }
  const state = readState();
  const tunnelAddress = state?.address ? canonicalIpv4(state.address) : null;
  if (tunnelAddress && target === tunnelAddress) {
    throw new Error("Resolved IP is not allowed");
  }
  const endpoints = await collectBlockedEndpointIps(state);
  if (endpoints.has(target)) {
    throw new Error("Use the node address inside the VPN, not the Amnezia endpoint");
  }
  if (PROTECTED_DB_IPS.has(target) || readResolvConfIps().has(target)) {
    throw new Error("Resolved IP is not allowed");
  }
  for (const cidr of await localCidrs()) {
    if (ipv4InCidr(target, cidr)) {
      throw new Error("Resolved IP is inside the container network");
    }
  }
}

function parseEndpointFromSetconf(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed || trimmed.startsWith("[")) {
    throw new Error("Invalid AmneziaWG endpoint");
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon <= 0) {
    throw new Error("Invalid AmneziaWG endpoint");
  }
  const host = trimmed.slice(0, colon).trim();
  const portRaw = trimmed.slice(colon + 1).trim();
  if (!/^(?:[1-9]\d{0,4})$/.test(portRaw)) {
    throw new Error("Invalid AmneziaWG endpoint");
  }
  const port = Number(portRaw);
  if (!host || /\s/.test(host) || host.includes(":") || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid AmneziaWG endpoint");
  }
  // Reject non-canonical all-numeric / octal IPv4 forms
  const labels = host.replace(/\.$/, "").split(".");
  if (labels.every((label) => /^(?:\d+|0x[0-9a-f]+)$/i.test(label)) && !isIpv4(host)) {
    throw new Error("Invalid AmneziaWG endpoint");
  }
  return { endpointHost: host, endpointPort: port };
}

function parseAndValidateSetconf(raw) {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > 64 * 1024) {
    throw new Error("Invalid AmneziaWG config");
  }
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let section = "none";
  let interfaces = 0;
  let peers = 0;
  const seenInterfaceKeys = new Set();
  const seenPeerKeys = new Set();
  const interfaceLines = [];
  const peerLines = [];
  const allowedIpEntries = [];
  let endpointHost = null;
  let endpointPort = null;
  let hasPrivateKey = false;
  let hasPublicKey = false;

  for (const rawLine of text.split("\n")) {
    const hash = rawLine.indexOf("#");
    const line = (hash === -1 ? rawLine : rawLine.slice(0, hash)).trim();
    if (!line) continue;

    if (/^\[interface\]$/i.test(line)) {
      interfaces += 1;
      if (interfaces > 1) throw new Error("AmneziaWG config must contain one interface");
      section = "interface";
      continue;
    }
    if (/^\[peer\]$/i.test(line)) {
      peers += 1;
      if (peers > 1) throw new Error("AmneziaWG config must contain one peer");
      section = "peer";
      continue;
    }
    if (section === "none" || line.startsWith("[")) {
      throw new Error("Refusing to apply an invalid AmneziaWG config");
    }

    const eq = line.indexOf("=");
    if (eq <= 0) {
      throw new Error("Refusing to apply an invalid AmneziaWG config");
    }
    const rawKey = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!rawKey || !value) {
      throw new Error("Refusing to apply an invalid AmneziaWG config");
    }
    const lowerKey = rawKey.toLowerCase();

    if (section === "interface") {
      const canonicalKey = INTERFACE_KEYS.get(lowerKey);
      if (!canonicalKey) {
        throw new Error("Refusing to apply a config that changes routes or runs scripts");
      }
      if (seenInterfaceKeys.has(canonicalKey)) {
        throw new Error("Duplicate AmneziaWG interface field");
      }
      seenInterfaceKeys.add(canonicalKey);
      if (canonicalKey === "ListenPort") {
        if (!/^\d+$/.test(value)) {
          throw new Error("Invalid AmneziaWG ListenPort");
        }
        const port = Number(value);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
          throw new Error("AmneziaWG ListenPort must be between 1024 and 65535");
        }
      }
      if (canonicalKey === "PrivateKey") {
        hasPrivateKey = true;
      }
      interfaceLines.push(`${canonicalKey} = ${value}`);
      continue;
    }

    const canonicalKey = PEER_KEYS.get(lowerKey);
    if (!canonicalKey) {
      throw new Error("Refusing to apply a config that changes routes or runs scripts");
    }
    if (canonicalKey === "AllowedIPs") {
      allowedIpEntries.push(value);
      continue;
    }
    if (seenPeerKeys.has(canonicalKey)) {
      throw new Error("Duplicate AmneziaWG peer field");
    }
    seenPeerKeys.add(canonicalKey);

    if (canonicalKey === "Endpoint") {
      const parsed = parseEndpointFromSetconf(value);
      endpointHost = parsed.endpointHost;
      endpointPort = parsed.endpointPort;
      peerLines.push(`Endpoint = ${endpointHost}:${endpointPort}`);
      continue;
    }
    if (canonicalKey === "PublicKey") {
      hasPublicKey = true;
    }
    peerLines.push(`${canonicalKey} = ${value}`);
  }

  if (interfaces !== 1 || peers !== 1 || !hasPrivateKey || !hasPublicKey || !endpointHost || !endpointPort || allowedIpEntries.length === 0) {
    throw new Error("Invalid AmneziaWG config");
  }

  peerLines.push(`AllowedIPs = ${allowedIpEntries.join(", ")}`);
  const setconf = `[Interface]\n${interfaceLines.join("\n")}\n\n[Peer]\n${peerLines.join("\n")}\n`;
  return { setconf, endpointHost, endpointPort };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSocket() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (fs.existsSync(AWG_SOCK_PATH)) {
      return;
    }
    if (!daemon) {
      throw new Error(redact(daemonError || "AmneziaWG process stopped"));
    }
    await sleep(100);
  }
  throw new Error("AmneziaWG socket did not appear");
}

async function configure(apply) {
  fs.mkdirSync("/run/awg", { recursive: true, mode: 0o750 });
  fs.mkdirSync("/var/run/amneziawg", { recursive: true, mode: 0o755 });

  writeFileAtomic(
    STATE_PATH,
    JSON.stringify({
      address: apply.address,
      endpointHost: apply.endpointHost,
      endpointPort: apply.endpointPort,
    }),
    0o600,
  );

  fs.writeFileSync(CONF_PATH, apply.setconf, { mode: 0o600 });
  try {
    await waitForSocket();
    let configured = false;
    let last = "awg setconf failed";
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await run("awg", ["setconf", IFACE, CONF_PATH]);
        configured = true;
        break;
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
        await sleep(100);
      }
    }
    if (!configured) {
      throw new Error(last);
    }
  } finally {
    try {
      fs.unlinkSync(CONF_PATH);
    } catch {
      // already removed
    }
  }

  await run("ip", ["addr", "replace", `${apply.address}/32`, "dev", IFACE]);
  await run("ip", ["link", "set", "dev", IFACE, "mtu", String(apply.mtu), "up"]);
  await run("iptables", [
    "-t",
    "mangle",
    "-C",
    "OUTPUT",
    "-o",
    IFACE,
    "-p",
    "tcp",
    "--tcp-flags",
    "SYN,RST",
    "SYN",
    "-j",
    "TCPMSS",
    "--clamp-mss-to-pmtu",
  ]).catch(() =>
    run("iptables", [
      "-t",
      "mangle",
      "-A",
      "OUTPUT",
      "-o",
      IFACE,
      "-p",
      "tcp",
      "--tcp-flags",
      "SYN,RST",
      "SYN",
      "-j",
      "TCPMSS",
      "--clamp-mss-to-pmtu",
    ]),
  );
}

function scheduleRestart() {
  if (stopping || !lastApply || restartTimer) {
    return;
  }
  if (restartCount >= MAX_RESTARTS) {
    lastError = "AmneziaWG process stopped";
    return;
  }
  restartCount += 1;
  const apply = lastApply;
  const expectedGen = generation;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    enqueueMutation(async () => {
      if (stopping || lastApply !== apply || generation !== expectedGen) {
        return;
      }
      const savedRecords = readRouteRecords();
      try {
        fs.unlinkSync(AWG_SOCK_PATH);
      } catch {
        // already gone
      }
      await run("ip", ["link", "del", "dev", IFACE]).catch(() => {});
      await startDaemon(apply);
      lastError = "";
      const restoredIps = new Set();
      for (const record of savedRecords) {
        if (restoredIps.has(record.ip)) continue;
        restoredIps.add(record.ip);
        try {
          await replaceRoute(record.ip);
        } catch {
          // keep restoring other routes
        }
      }
    }).catch((error) => {
      lastError = redact(error instanceof Error ? error.message : String(error));
    });
  }, 1000 * restartCount);
}

function startDaemon(apply) {
  const token = generation + 1;
  generation = token;
  stopping = false;
  daemonError = "";
  const child = spawn("/usr/local/bin/amneziawg-go", ["-f", IFACE], {
    env: CHILD_ENV,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });
  daemon = child;
  daemonExitPromise = exitPromise;

  const stderrDecoder = new StringDecoder("utf8");
  child.stderr.on("data", (chunk) => {
    daemonError = (daemonError + stderrDecoder.write(chunk)).slice(-2000);
  });
  child.on("error", (error) => {
    daemonError = (daemonError + String(error?.message || error)).slice(-2000);
    resolveExit();
    if (daemon === child) {
      daemon = null;
      daemonExitPromise = null;
    }
  });
  child.on("exit", () => {
    daemonError = (daemonError + stderrDecoder.end()).slice(-2000);
    resolveExit();
    if (token !== generation) {
      return;
    }
    if (daemon === child) {
      daemon = null;
      daemonExitPromise = null;
    }
    scheduleRestart();
  });
  return configure(apply);
}

async function applyConfig(payload) {
  if (!payload || typeof payload.setconf !== "string" || !isIpv4(payload.address)) {
    throw new Error("Invalid AmneziaWG apply request");
  }
  const mtu = Number(payload.mtu);
  if (!Number.isInteger(mtu) || mtu < 1280 || mtu > 1500) {
    throw new Error("AmneziaWG MTU must be between 1280 and 1500");
  }
  const parsed = parseAndValidateSetconf(payload.setconf);
  if (
    payload.endpointHost !== undefined &&
    String(payload.endpointHost).trim().toLowerCase() !== parsed.endpointHost.toLowerCase()
  ) {
    throw new Error("AmneziaWG endpoint mismatch");
  }
  if (
    payload.endpointPort !== undefined &&
    Number(payload.endpointPort) !== parsed.endpointPort
  ) {
    throw new Error("AmneziaWG endpoint mismatch");
  }

  await downTunnel(false);
  const address = await assertTunnelAddressAllowed(payload.address);
  const validated = {
    address,
    mtu,
    endpointHost: parsed.endpointHost,
    endpointPort: parsed.endpointPort,
    setconf: parsed.setconf,
  };

  lastError = "";
  try {
    await startDaemon(validated);
    lastApply = validated;
    restartCount = 0;
  } catch (error) {
    lastError = redact(error instanceof Error ? error.message : String(error));
    await downTunnel(true);
    throw error;
  }
}

async function waitForDaemonExit(child, exitPromise) {
  if (!child || !exitPromise) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const exited = await Promise.race([
    exitPromise.then(() => true),
    sleep(3000).then(() => false),
  ]);
  if (!exited) {
    try {
      child.kill("SIGKILL");
    } catch {
      return;
    }
    await Promise.race([exitPromise, sleep(1000)]);
  }
}

async function downTunnel(clearApply) {
  generation += 1;
  stopping = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  const runningChild = daemon;
  const runningExit = daemonExitPromise;
  daemon = null;
  daemonExitPromise = null;
  await waitForDaemonExit(runningChild, runningExit);

  try {
    fs.unlinkSync(AWG_SOCK_PATH);
  } catch {
    // already gone
  }
  await run("iptables", [
    "-t",
    "mangle",
    "-D",
    "OUTPUT",
    "-o",
    IFACE,
    "-p",
    "tcp",
    "--tcp-flags",
    "SYN,RST",
    "SYN",
    "-j",
    "TCPMSS",
    "--clamp-mss-to-pmtu",
  ]).catch(() => {});
  await run("ip", ["link", "del", "dev", IFACE]).catch(() => {});
  for (const file of [CONF_PATH, STATE_PATH, ROUTES_PATH]) {
    try {
      fs.unlinkSync(file);
    } catch {
      // already gone
    }
  }
  if (clearApply) {
    lastApply = null;
    restartCount = 0;
  }
  stopping = false;
}

async function interfaceUp() {
  if (!daemon) return false;
  try {
    const { stdout } = await run("ip", ["-json", "link", "show", "dev", IFACE]);
    const parsed = JSON.parse(stdout || "[]");
    if (!Array.isArray(parsed) || parsed.length === 0) return false;
    const flags = parsed[0]?.flags;
    return Array.isArray(flags) && flags.includes("UP") && Boolean(daemon);
  } catch {
    return false;
  }
}

async function status() {
  const up = await interfaceUp();
  if (!up) {
    return { up: false, latestHandshake: null, rx: 0, tx: 0, error: lastError || null };
  }
  try {
    const peer = await readAwgDumpPeer();
    return {
      up: true,
      latestHandshake: peer?.latestHandshake ?? null,
      rx: peer?.rx ?? 0,
      tx: peer?.tx ?? 0,
      error: null,
    };
  } catch (error) {
    return {
      up: true,
      latestHandshake: null,
      rx: 0,
      tx: 0,
      error: redact(error instanceof Error ? error.message : String(error)),
    };
  }
}

async function replaceRoute(ip) {
  const canonical = canonicalIpv4(ip);
  if (!canonical) {
    throw new Error("Only IPv4 host routes are allowed");
  }
  const state = readState();
  if (!state?.address || !(await interfaceUp())) {
    throw new Error("AmneziaWG is down");
  }
  await assertRouteAllowed(canonical);
  await run("ip", ["route", "replace", `${canonical}/32`, "dev", IFACE, "src", state.address]);
  const got = await run("ip", ["route", "get", canonical]);
  return got.stdout.trim();
}

async function deleteHostRoute(ip) {
  try {
    await run("ip", ["route", "del", `${ip}/32`, "dev", IFACE]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/No such process|not found|Cannot find device/i.test(message)) return;
    throw new Error("AmneziaWG route removal failed");
  }
}

async function ensureRoute(ip, host) {
  const canonical = canonicalIpv4(ip);
  const routeHost = validRouteHost(host);
  if (!canonical || !routeHost) {
    throw new Error("Only IPv4 host routes are allowed");
  }
  const records = readRouteRecords();
  const routeGet = await replaceRoute(canonical);
  const next = records.filter((record) => record.host.toLowerCase() !== routeHost.toLowerCase());
  next.push({ ip: canonical, host: routeHost });
  writeRouteRecords(next);
  return { ip: canonical, routeGet };
}

async function removeRoute(ip) {
  const canonical = canonicalIpv4(ip);
  if (!canonical) {
    throw new Error("Only IPv4 host routes are allowed");
  }
  await deleteHostRoute(canonical);
  writeRouteRecords(readRouteRecords().filter((record) => record.ip !== canonical));
  return { ip: canonical };
}

async function dropHost(host) {
  const routeHost = validRouteHost(host);
  if (!routeHost) throw new Error("AmneziaWG host is invalid");
  writeRouteRecords(
    readRouteRecords().filter((record) => record.host.toLowerCase() !== routeHost.toLowerCase()),
  );
  return { host: routeHost };
}

async function syncRoutes(routes) {
  if (!Array.isArray(routes)) throw new Error("Only IPv4 host routes are allowed");
  const desired = [];
  const seenHosts = new Set();
  const seenBare = new Set();
  for (const route of routes) {
    const ip = canonicalIpv4(route?.ip);
    const hostText = String(route?.host ?? "").trim();
    if (!ip) throw new Error("Only IPv4 host routes are allowed");
    if (hostText && !validRouteHost(hostText)) throw new Error("AmneziaWG host is invalid");
    const hostKey = hostText.toLowerCase();
    if (hostKey) {
      if (seenHosts.has(hostKey)) continue;
      seenHosts.add(hostKey);
    } else if (seenBare.has(ip)) {
      continue;
    } else {
      seenBare.add(ip);
    }
    desired.push({ ip, host: hostText });
  }
  const desiredIps = new Set(desired.map((route) => route.ip));
  const kernel = (await interfaceUp()) ? kernelHostIps(await readKernelDump()) : [];
  const toInstall = [...desiredIps].filter((ip) => !kernel.includes(ip));
  for (const address of toInstall) {
    await assertRouteAllowed(address);
  }
  for (const address of kernel) {
    if (!desiredIps.has(address)) await deleteHostRoute(address);
  }
  for (const address of toInstall) {
    await replaceRoute(address);
  }
  writeRouteRecords(desired);
  return { routes: desired };
}

async function listRoutes() {
  const up = await interfaceUp();
  const records = readRouteRecords();
  if (!up) return { up: false, kernel: [], records };
  let kernel;
  try {
    kernel = await readKernelDump();
  } catch {
    throw new Error("AmneziaWG route list failed");
  }
  return { up: true, kernel, records };
}

async function handle(message) {
  const command = message?.cmd;
  if (command === "status") return status();
  if (command === "routes") return listRoutes();
  if (command === "apply") return enqueueMutation(() => applyConfig(message));
  if (command === "down") {
    return enqueueMutation(async () => {
      await downTunnel(true);
      lastError = "";
      return { up: false };
    });
  }
  if (command === "ensure-route") {
    return enqueueMutation(() => ensureRoute(message.ip, message.host));
  }
  if (command === "remove-route") {
    return enqueueMutation(() => removeRoute(message.ip));
  }
  if (command === "drop-host") {
    return enqueueMutation(() => dropHost(message.host));
  }
  if (command === "sync-routes") {
    return enqueueMutation(() => syncRoutes(message.routes));
  }
  throw new Error("Unknown AmneziaWG helper command");
}

const nodejsGid = resolveNodejsGid();
fs.mkdirSync("/run/awg", { recursive: true, mode: 0o750 });
if (nodejsGid !== null && typeof process.getuid === "function" && process.getuid() === 0) {
  try {
    fs.chownSync("/run/awg", 0, nodejsGid);
  } catch {
    // entrypoint also sets ownership
  }
}

const TMP_SOCKET_PATH = `${SOCKET_PATH}.tmp.${process.pid}`;
for (const stale of [TMP_SOCKET_PATH, SOCKET_PATH]) {
  try {
    fs.unlinkSync(stale);
  } catch {
    // first start
  }
}

const server = net.createServer((socket) => {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let receivedBytes = 0;
  let handled = false;

  socket.on("error", () => {});
  socket.setTimeout(IPC_SOCKET_TIMEOUT_MS, () => {
    socket.destroy();
  });

  const reply = (payload) => {
    if (!socket.destroyed && socket.writable) {
      socket.end(`${JSON.stringify(payload)}\n`);
    }
  };

  socket.on("data", (chunk) => {
    if (handled) {
      return;
    }
    receivedBytes += chunk.length;
    if (receivedBytes > MAX_IPC_BYTES) {
      handled = true;
      socket.destroy();
      return;
    }
    buffer += decoder.write(chunk);
    const newline = buffer.indexOf("\n");
    if (newline === -1) {
      return;
    }
    handled = true;
    const line = buffer.slice(0, newline);
    buffer = "";
    Promise.resolve()
      .then(() => handle(JSON.parse(line)))
      .then((result) => {
        reply({ ok: true, result });
      })
      .catch((error) => {
        reply({
          ok: false,
          error: redact(error instanceof Error ? error.message : String(error)),
        });
      });
  });
});

server.on("error", (error) => {
  console.error(redact(error instanceof Error ? error.message : String(error)));
  process.exit(1);
});

server.listen(TMP_SOCKET_PATH, () => {
  try {
    fs.chmodSync(TMP_SOCKET_PATH, 0o660);
    if (nodejsGid !== null && typeof process.getuid === "function" && process.getuid() === 0) {
      fs.chownSync(TMP_SOCKET_PATH, 0, nodejsGid);
    }
    fs.renameSync(TMP_SOCKET_PATH, SOCKET_PATH);
  } catch (error) {
    console.error(redact(error instanceof Error ? error.message : String(error)));
    try {
      fs.unlinkSync(TMP_SOCKET_PATH);
    } catch {
      // ignore
    }
    process.exit(1);
  }
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  enqueueMutation(() => downTunnel(true))
    .catch(() => {})
    .finally(() => {
      try {
        fs.unlinkSync(SOCKET_PATH);
      } catch {
        // ignore
      }
      process.exit(0);
    });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
