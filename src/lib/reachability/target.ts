import {
  extractMappedIpv4FromBigInt,
  isNonCanonicalIpv4Like,
  isValidHostnameSyntax,
  parseIpv6ToBigInt,
  parseStrictIpv4ToInt,
} from "@/lib/validations/ssh-host";

const BLOCKED_NAMES = new Set(["localhost", "localhost.localdomain", "metadata.google.internal"]);

const UNSAFE_PROBE_IPV4_RANGES: ReadonlyArray<readonly [number, number]> = [
  [parseStrictIpv4ToInt("0.0.0.0")!, parseStrictIpv4ToInt("0.255.255.255")!],
  [parseStrictIpv4ToInt("127.0.0.0")!, parseStrictIpv4ToInt("127.255.255.255")!],
  [parseStrictIpv4ToInt("169.254.0.0")!, parseStrictIpv4ToInt("169.254.255.255")!],
  [parseStrictIpv4ToInt("224.0.0.0")!, parseStrictIpv4ToInt("255.255.255.255")!],
];

const BIGINT_ZERO = BigInt(0);
const BIGINT_ONE = BigInt(1);

const UNSAFE_PROBE_IPV6_PREFIXES: ReadonlyArray<readonly [bigint, number]> = [
  [BIGINT_ZERO, 128], // ::/128 unspecified
  [BIGINT_ONE, 128], // ::1/128 loopback
  [BIGINT_ZERO, 96], // ::/96 deprecated IPv4-compatible
  [parseIpv6ToBigInt("fe80::")!, 10], // fe80::/10 link-local
  [parseIpv6ToBigInt("ff00::")!, 8], // ff00::/8 multicast
  [parseIpv6ToBigInt("64:ff9b::")!, 96], // 64:ff9b::/96 NAT64
  [parseIpv6ToBigInt("100::")!, 64], // 100::/64 discard-only
];

function isIpv6InPrefix(ip: bigint, network: bigint, prefixBits: number): boolean {
  const shift = BigInt(128 - prefixBits);
  return ip >> shift === network >> shift;
}

function isUnsafeProbeIpv4(ip: string): boolean {
  const ipv4 = parseStrictIpv4ToInt(ip);
  if (ipv4 == null) {
    return true;
  }
  return UNSAFE_PROBE_IPV4_RANGES.some(([start, end]) => ipv4 >= start && ipv4 <= end);
}

/** Stored servers may be private or CGNAT. Block only destinations that must not be probed. */
function isUnsafeProbeAddress(ip: string): boolean {
  const trimmed = ip.trim();
  if (!trimmed) {
    return true;
  }

  if (trimmed.includes(":")) {
    const ipv6 = parseIpv6ToBigInt(trimmed);
    if (ipv6 === null) {
      return true;
    }
    const mappedIpv4 = extractMappedIpv4FromBigInt(ipv6);
    if (mappedIpv4) {
      return isUnsafeProbeIpv4(mappedIpv4);
    }
    return UNSAFE_PROBE_IPV6_PREFIXES.some(([network, prefix]) =>
      isIpv6InPrefix(ipv6, network, prefix),
    );
  }

  return isUnsafeProbeIpv4(trimmed);
}

/** Skip addresses ping must not be aimed at. Ordinary hostnames are probed as stored. */
export function shouldSkipPingHost(host: string): boolean {
  const trimmed = host.trim();
  if (!trimmed || trimmed.length > 253 || trimmed.includes("%") || /\s/.test(trimmed)) {
    return true;
  }

  if (trimmed.includes(":") || parseStrictIpv4ToInt(trimmed) !== null) {
    return isUnsafeProbeAddress(trimmed);
  }

  const normalized = trimmed.toLowerCase();
  if (normalized.includes("..")) {
    return true;
  }
  const canonicalName = normalized.endsWith(".") ? normalized.slice(0, -1) : normalized;
  if (!canonicalName || BLOCKED_NAMES.has(canonicalName)) {
    return true;
  }

  if (isNonCanonicalIpv4Like(canonicalName)) {
    return true;
  }

  if (!isValidHostnameSyntax(trimmed)) {
    return true;
  }

  return false;
}
