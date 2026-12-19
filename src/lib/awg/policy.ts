import {
  isNonCanonicalIpv4Like,
  isValidHostnameSyntax,
  parseStrictIpv4ToInt,
} from "@/lib/validations/ssh-host";

export const AWG_INTERFACE = "awg0";
export const AWG_CONF_MAX_BYTES = 64 * 1024;

/** Thrown when an AWG destination is rejected by static/routing policy (distinct from transient DNS errors). */
export class AwgPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AwgPolicyError";
  }
}

export function isIpv4(value: string): boolean {
  return parseStrictIpv4ToInt(value.trim()) !== null;
}

export function ipv4ToInt(ip: string): number | null {
  return parseStrictIpv4ToInt(ip.trim());
}

/** Kernel and wire form: strict dotted-quad IPv4 with no leading zeros. */
export function canonicalIpv4(ip: string): string | null {
  const value = ipv4ToInt(ip);
  if (value === null) return null;
  return [
    (value >>> 24) & 255,
    (value >>> 16) & 255,
    (value >>> 8) & 255,
    value & 255,
  ].join(".");
}

export function ipv4InCidr(ip: string, cidr: string): boolean {
  const parts = cidr.trim().split("/");
  if (parts.length > 2) {
    return false;
  }
  const [network, prefixRaw] = parts;
  if (prefixRaw !== undefined && !/^(?:0|[1-9]\d?)$/.test(prefixRaw)) {
    return false;
  }
  const prefix = prefixRaw === undefined ? 32 : Number(prefixRaw);
  const ipInt = ipv4ToInt(ip);
  const networkInt = network ? ipv4ToInt(network) : null;
  if (ipInt === null || networkInt === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  if (prefix === 0) {
    return true;
  }
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (networkInt & mask);
}

/** Addresses that must never be steered into awg0, even for an opted-in node. */
export function awgDestinationBlockReason(
  ip: string,
  options: {
    endpointIp?: string | null;
    endpointIps?: readonly string[];
    tunnelAddress?: string | null;
    containerCidrs?: string[];
  } = {},
): string | null {
  const trimmed = ip.trim();
  const value = ipv4ToInt(trimmed);
  if (value === null) {
    return "AmneziaWG destinations must be IPv4";
  }

  const target = canonicalIpv4(trimmed);
  if (!target) {
    return "AmneziaWG destinations must be IPv4";
  }

  const first = value >>> 24;
  if (first === 0 || first === 127 || first >= 224) {
    return "Resolved IP is not allowed";
  }
  if (first === 169 && ((value >>> 16) & 0xff) === 254) {
    return "Resolved IP is not allowed";
  }

  const endpointCandidates = [
    ...(options.endpointIp ? [options.endpointIp] : []),
    ...(options.endpointIps ?? []),
  ];
  for (const candidate of endpointCandidates) {
    const endpoint = canonicalIpv4(candidate);
    if (endpoint && target === endpoint) {
      return "Use the node address inside the VPN, not the Amnezia endpoint";
    }
  }

  const tunnel = options.tunnelAddress ? canonicalIpv4(options.tunnelAddress) : null;
  if (tunnel && target === tunnel) {
    return "Resolved IP is not allowed";
  }
  for (const cidr of options.containerCidrs ?? []) {
    if (ipv4InCidr(target, cidr)) {
      return "Resolved IP is inside the container network";
    }
  }
  return null;
}

export function validateAwgHost(host: string): string | null {
  const trimmed = host.trim();
  if (!trimmed) {
    return "Host is required";
  }
  if (trimmed.length > 253) {
    return "Host is too long";
  }
  if (trimmed.includes(":")) {
    return "AmneziaWG destinations must be IPv4";
  }
  if (isIpv4(trimmed)) {
    return awgDestinationBlockReason(trimmed);
  }

  const normalized = trimmed.toLowerCase();
  if (normalized.includes("..")) {
    return "Host contains invalid characters";
  }
  const canonicalName = normalized.endsWith(".") ? normalized.slice(0, -1) : normalized;
  if (!canonicalName) {
    return "Host is required";
  }
  if (isNonCanonicalIpv4Like(canonicalName)) {
    return "AmneziaWG destinations must be IPv4";
  }
  if (
    canonicalName === "localhost" ||
    canonicalName === "localhost.localdomain" ||
    canonicalName === "metadata.google.internal" ||
    canonicalName === "host.docker.internal"
  ) {
    return "Host is not allowed";
  }
  if (canonicalName.endsWith(".local") || canonicalName.endsWith(".internal")) {
    return "Host is not allowed";
  }
  if (!isValidHostnameSyntax(trimmed)) {
    return "Host contains invalid characters";
  }
  return null;
}

export function ipv4CoveredByAllowedIps(ip: string, allowedIps: string): boolean {
  const ranges = allowedIps
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return ranges.some((cidr) => {
    if (cidr.includes(":")) {
      return false;
    }
    return ipv4InCidr(ip, cidr);
  });
}

export function routeDevice(routeGetOutput: string): string | null {
  const match = routeGetOutput.match(/\bdev\s+(\S+)/);
  return match?.[1] ?? null;
}

/** Refuse to dial unless the kernel will send this address into awg0. */
export function assertAwgConnectAllowed(tunnelUp: boolean, routeGetOutput: string): void {
  if (!tunnelUp) {
    throw new Error("AmneziaWG is down");
  }
  if (routeDevice(routeGetOutput) !== AWG_INTERFACE) {
    throw new Error("Refusing to connect outside AmneziaWG");
  }
}
