import { awgDestinationBlockReason, isIpv4 } from "@/lib/awg/policy";
import {
  isNonCanonicalIpv4Like,
  isValidHostnameSyntax,
  parseIpv6ToBigInt,
} from "@/lib/validations/ssh-host";

export const AWG_CONF_MAX_BYTES = 64 * 1024;
export const DEFAULT_AWG_MTU = 1280;
export const DEFAULT_AWG_KEEPALIVE = 25;

const INTERFACE_KEYS = new Map<string, string>(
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

const PEER_KEYS = new Map<string, string>(
  [
    "PublicKey",
    "PresharedKey",
    "AllowedIPs",
    "Endpoint",
    "PersistentKeepalive",
    "AdvancedSecurity",
  ].map((key) => [key.toLowerCase(), key]),
);

const QUICK_ONLY_KEYS = new Set(
  [
    "Address",
    "DNS",
    "MTU",
    "Table",
    "PreUp",
    "PostUp",
    "PreDown",
    "PostDown",
    "SaveConfig",
  ].map((key) => key.toLowerCase()),
);

export type SanitizedAwgConfig = {
  address: string;
  mtu: number;
  endpointHost: string;
  endpointPort: number;
  allowedIps: string;
  peerPublicKey: string;
  keepalive: number;
  setconf: string;
};

type Section = "none" | "interface" | "peer";

function fail(message: string): never {
  throw new Error(message);
}

function safeFieldLabel(key: string): string | null {
  return /^[A-Za-z0-9_-]{1,64}$/.test(key) ? key : null;
}

function stripComment(line: string): string {
  const mark = line.indexOf("#");
  return (mark === -1 ? line : line.slice(0, mark)).trim();
}

function validatePrefix(prefix: string, max: number): boolean {
  if (!/^(?:0|[1-9]\d{0,2})$/.test(prefix)) {
    return false;
  }
  const num = Number(prefix);
  return Number.isInteger(num) && num >= 0 && num <= max;
}

function isValidCidr(entry: string): boolean {
  const parts = entry.split("/");
  if (parts.length !== 2) {
    return false;
  }
  const [network, prefix] = parts;
  if (!network || !prefix) {
    return false;
  }
  if (network.includes(":")) {
    return parseIpv6ToBigInt(network) !== null && validatePrefix(prefix, 128);
  }
  return isIpv4(network) && validatePrefix(prefix, 32);
}

function parseEndpoint(value: string): { host: string; port: number } {
  const trimmed = value.trim();
  const bracket = trimmed.match(/^\[([^\]]+)\]:(\d+)$/);
  if (bracket) {
    fail("AmneziaWG endpoint must be an IPv4 address or hostname");
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon <= 0) {
    fail("AmneziaWG endpoint must include a port");
  }
  const host = trimmed.slice(0, colon).trim();
  const portRaw = trimmed.slice(colon + 1).trim();
  if (!/^[1-9]\d{0,4}$/.test(portRaw)) {
    fail("AmneziaWG endpoint must include a port");
  }
  const port = Number(portRaw);
  if (!host || /\s/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    fail("AmneziaWG endpoint must include a port");
  }
  if (host.includes(":")) {
    fail("AmneziaWG endpoint must be an IPv4 address or hostname");
  }
  if (!isIpv4(host)) {
    const withoutDot = host.endsWith(".") ? host.slice(0, -1) : host;
    if (isNonCanonicalIpv4Like(withoutDot) || !isValidHostnameSyntax(host)) {
      fail("AmneziaWG endpoint must be an IPv4 address or hostname");
    }
  }
  return { host, port };
}

function parseAddress(value: string): string {
  const entries = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    fail("AmneziaWG address must be IPv4");
  }

  let ipv4Address: string | null = null;
  for (const entry of entries) {
    const parts = entry.split("/");
    if (parts.length > 2) {
      fail("AmneziaWG address prefix is invalid");
    }
    const [ip, prefix] = parts;
    if (!ip) {
      fail("AmneziaWG address must be IPv4");
    }
    if (ip.includes(":")) {
      if (parseIpv6ToBigInt(ip) === null) {
        fail("AmneziaWG address is invalid");
      }
      if (prefix !== undefined && !validatePrefix(prefix, 128)) {
        fail("AmneziaWG address prefix is invalid");
      }
      continue;
    }
    if (!isIpv4(ip)) {
      fail("AmneziaWG address must be IPv4");
    }
    if (prefix !== undefined && !validatePrefix(prefix, 32)) {
      fail("AmneziaWG address prefix is invalid");
    }
    const blocked = awgDestinationBlockReason(ip);
    if (blocked) {
      fail("AmneziaWG address is not allowed");
    }
    if (!ipv4Address) {
      ipv4Address = ip;
    }
  }

  if (!ipv4Address) {
    fail("AmneziaWG address must be IPv4");
  }
  return ipv4Address;
}

function parseAllowedIps(value: string): string[] {
  const entries = value.split(",").map((part) => part.trim());
  if (entries.length === 0 || entries.some((entry) => !entry)) {
    fail("AmneziaWG AllowedIPs is invalid");
  }
  for (const entry of entries) {
    if (!isValidCidr(entry)) {
      fail("AmneziaWG AllowedIPs is invalid");
    }
  }
  return entries;
}

function parseKeepalive(value: string): { keepalive: number; rendered: string } {
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === "off") {
    return { keepalive: 0, rendered: "0" };
  }
  const match = trimmed.match(/^(\d+)(?:-(\d+))?$/);
  if (!match) {
    fail("AmneziaWG PersistentKeepalive is invalid");
  }
  const first = Number(match[1]);
  if (!Number.isInteger(first) || first < 0 || first > 65535) {
    fail("AmneziaWG PersistentKeepalive is invalid");
  }
  if (match[2] !== undefined) {
    const second = Number(match[2]);
    if (!Number.isInteger(second) || second < 0 || second > 65535 || first > second) {
      fail("AmneziaWG PersistentKeepalive is invalid");
    }
    return { keepalive: first, rendered: `${first}-${second}` };
  }
  return { keepalive: first, rendered: String(first) };
}

function renderSetconf(interfaceLines: string[], peerLines: string[]): string {
  return `[Interface]\n${interfaceLines.join("\n")}\n\n[Peer]\n${peerLines.join("\n")}\n`;
}

export function parseAmneziaWgConf(input: string): SanitizedAwgConfig {
  if (Buffer.byteLength(input, "utf8") > AWG_CONF_MAX_BYTES) {
    fail("AmneziaWG config is too large");
  }

  const text = input.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmedStart = text.trim();
  if (
    trimmedStart.startsWith("{") ||
    trimmedStart.startsWith("PK") ||
    /\[amneziavpn\]/i.test(trimmedStart)
  ) {
    fail("Upload one AmneziaWG .conf file, not an AmneziaVPN backup");
  }
  if (!/^\[interface\]\s*(?:#.*)?$/im.test(text) || !/^\[peer\]\s*(?:#.*)?$/im.test(text)) {
    fail("Upload one AmneziaWG .conf file, not an AmneziaVPN backup");
  }

  let section: Section = "none";
  let peers = 0;
  let interfaces = 0;
  const seenInterfaceKeys = new Set<string>();
  const seenPeerKeys = new Set<string>();
  const interfaceLines: string[] = [];
  const peerLines: string[] = [];
  const allowedIpEntries: string[] = [];
  let address: string | null = null;
  let mtu = DEFAULT_AWG_MTU;
  let sawMtu = false;
  let endpointHost: string | null = null;
  let endpointPort: number | null = null;
  let peerPublicKey: string | null = null;
  let keepalive = DEFAULT_AWG_KEEPALIVE;
  let sawKeepalive = false;

  for (const rawLine of text.split("\n")) {
    const line = stripComment(rawLine);
    if (!line) {
      continue;
    }
    if (/^\[interface\]$/i.test(line)) {
      interfaces += 1;
      if (interfaces > 1) {
        fail("AmneziaWG config must contain one interface");
      }
      section = "interface";
      continue;
    }
    if (/^\[peer\]$/i.test(line)) {
      peers += 1;
      if (peers > 1) {
        fail("AmneziaWG config must contain one peer");
      }
      section = "peer";
      continue;
    }
    if (section === "none" || line.startsWith("[")) {
      fail("Unsupported AmneziaWG section or field");
    }

    const splitAt = line.indexOf("=");
    if (splitAt <= 0) {
      fail("Invalid AmneziaWG config line");
    }
    const rawKey = line.slice(0, splitAt).trim();
    const value = line.slice(splitAt + 1).trim();
    const safeKey = safeFieldLabel(rawKey);
    if (!rawKey || !value || value.includes("\n")) {
      fail(safeKey ? `Invalid AmneziaWG field: ${safeKey}` : "Invalid AmneziaWG config line");
    }

    const lowerKey = rawKey.toLowerCase();

    if (section === "interface") {
      if (lowerKey === "address") {
        if (address !== null) {
          fail("Duplicate AmneziaWG field: Address");
        }
        address = parseAddress(value);
        continue;
      }
      if (lowerKey === "mtu") {
        if (sawMtu) {
          fail("Duplicate AmneziaWG field: MTU");
        }
        if (!/^\d+$/.test(value)) {
          fail("AmneziaWG MTU must be between 1280 and 1500");
        }
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1280 || parsed > 1500) {
          fail("AmneziaWG MTU must be between 1280 and 1500");
        }
        mtu = parsed;
        sawMtu = true;
        continue;
      }
      if (QUICK_ONLY_KEYS.has(lowerKey)) {
        continue;
      }
      const canonicalKey = INTERFACE_KEYS.get(lowerKey);
      if (!canonicalKey) {
        fail(safeKey ? `Unsupported AmneziaWG field: ${safeKey}` : "Unsupported AmneziaWG field");
      }
      if (seenInterfaceKeys.has(canonicalKey)) {
        fail(`Duplicate AmneziaWG field: ${canonicalKey}`);
      }
      seenInterfaceKeys.add(canonicalKey);
      if (canonicalKey === "ListenPort") {
        if (!/^\d+$/.test(value)) {
          fail("AmneziaWG ListenPort must be between 1024 and 65535");
        }
        const port = Number(value);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
          fail("AmneziaWG ListenPort must be between 1024 and 65535");
        }
      }
      interfaceLines.push(`${canonicalKey} = ${value}`);
      continue;
    }

    if (QUICK_ONLY_KEYS.has(lowerKey)) {
      fail(safeKey ? `Unsupported AmneziaWG field: ${safeKey}` : "Unsupported AmneziaWG field");
    }
    const canonicalKey = PEER_KEYS.get(lowerKey);
    if (!canonicalKey) {
      fail(safeKey ? `Unsupported AmneziaWG field: ${safeKey}` : "Unsupported AmneziaWG field");
    }

    if (canonicalKey === "AllowedIPs") {
      allowedIpEntries.push(...parseAllowedIps(value));
      continue;
    }

    if (seenPeerKeys.has(canonicalKey)) {
      fail(`Duplicate AmneziaWG field: ${canonicalKey}`);
    }
    seenPeerKeys.add(canonicalKey);

    if (canonicalKey === "Endpoint") {
      const endpoint = parseEndpoint(value);
      endpointHost = endpoint.host;
      endpointPort = endpoint.port;
      peerLines.push(`Endpoint = ${endpoint.host}:${endpoint.port}`);
      continue;
    }
    if (canonicalKey === "PublicKey") {
      peerPublicKey = value;
      peerLines.push(`PublicKey = ${value}`);
      continue;
    }
    if (canonicalKey === "PersistentKeepalive") {
      const parsed = parseKeepalive(value);
      keepalive = parsed.keepalive;
      sawKeepalive = true;
      peerLines.push(`PersistentKeepalive = ${parsed.rendered}`);
      continue;
    }
    peerLines.push(`${canonicalKey} = ${value}`);
  }

  if (interfaces !== 1 || peers !== 1) {
    fail("AmneziaWG config must contain one interface and one peer");
  }
  const allowedIps = allowedIpEntries.join(", ");
  if (
    !address ||
    !endpointHost ||
    endpointPort === null ||
    allowedIpEntries.length === 0 ||
    !peerPublicKey
  ) {
    fail("AmneziaWG config is missing Address, PrivateKey, PublicKey, AllowedIPs, or Endpoint");
  }
  if (!seenInterfaceKeys.has("PrivateKey")) {
    fail("AmneziaWG config is missing Address, PrivateKey, PublicKey, AllowedIPs, or Endpoint");
  }
  peerLines.push(`AllowedIPs = ${allowedIps}`);
  if (!sawKeepalive) {
    peerLines.push(`PersistentKeepalive = ${DEFAULT_AWG_KEEPALIVE}`);
  }

  const setconf = renderSetconf(interfaceLines, peerLines);
  if (/\b(?:DNS|Table|Address|PreUp|PostUp|PreDown|PostDown|SaveConfig)\s*=/i.test(setconf)) {
    fail("AmneziaWG config still contains routing or script fields");
  }

  return {
    address,
    mtu,
    endpointHost,
    endpointPort,
    allowedIps,
    peerPublicKey,
    keepalive,
    setconf,
  };
}
