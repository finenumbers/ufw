const BIGINT_ZERO = BigInt(0);
const BIGINT_ONE = BigInt(1);
const BIGINT_SIXTEEN = BigInt(16);
const BIGINT_THIRTY_TWO = BigInt(32);
const BIGINT_FFFF = BigInt(0xffff);
const BIGINT_IPV4_MASK = BigInt(0xffffffff);

const BLOCKED_LITERAL_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
]);

const METADATA_IPV4 = "169.254.169.254";

export const DOCKER_HOST_ALIAS = "host.docker.internal";

export const DOCKER_HOST_UNRESOLVED_MESSAGE = "Docker host alias did not resolve";

export const DOCKER_HOST_UNROUTABLE_MESSAGE =
  "Docker host alias did not resolve to a private address";

export type SshTargetPolicy = {
  allowDockerHost: boolean;
  allowedCidrs: string[];
};

export const DEFAULT_SSH_TARGET_POLICY: SshTargetPolicy = {
  allowDockerHost: false,
  allowedCidrs: [],
};

function stripSingleTrailingDot(value: string): string {
  return value.endsWith(".") ? value.slice(0, -1) : value;
}

export function isDockerHostAlias(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized.endsWith("..")) {
    return false;
  }
  return stripSingleTrailingDot(normalized) === DOCKER_HOST_ALIAS;
}

/** Strict dotted-quad IPv4 parser that rejects leading zeros (octal), shorthand, and integer forms. */
export function parseStrictIpv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }

  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      return null;
    }
    value = (value << 8) + octet;
  }

  return value >>> 0;
}

function intToIpv4(value: number): string {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join(".");
}

export function isStrictIpv4(ip: string): boolean {
  return parseStrictIpv4ToInt(ip) != null;
}

/**
 * Full RFC 4291 128-bit IPv6 parser supporting `::` compression and embedded strict IPv4 tails.
 * Rejects zone IDs, octal embedded IPv4, malformed compression, and out-of-range hextets.
 */
export function parseIpv6ToBigInt(ip: string): bigint | null {
  const trimmed = ip.trim();
  if (!trimmed.includes(":") || trimmed.includes("%")) {
    return null;
  }

  if (
    (trimmed.startsWith(":") && !trimmed.startsWith("::")) ||
    (trimmed.endsWith(":") && !trimmed.endsWith("::"))
  ) {
    return null;
  }

  const doubleColonParts = trimmed.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (side === "") {
      return [];
    }
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (!allowIpv4Tail || i !== tokens.length - 1) {
          return null;
        }
        const ipv4Int = parseStrictIpv4ToInt(token);
        if (ipv4Int === null) {
          return null;
        }
        groups.push((ipv4Int >>> 16) & 0xffff, ipv4Int & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) {
          return null;
        }
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]!, false);
    const right = parseSide(doubleColonParts[1]!, true);
    if (!left || !right) {
      return null;
    }
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      return null;
    }
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseSide(trimmed, true);
    if (!parsed || parsed.length !== 8) {
      return null;
    }
    groups = parsed;
  }

  let value = BIGINT_ZERO;
  for (const group of groups) {
    value = (value << BIGINT_SIXTEEN) | BigInt(group);
  }
  return value;
}

/** Extract IPv4 string if the 128-bit IPv6 address lies in `::ffff:0:0/96`. */
export function extractMappedIpv4FromBigInt(ipv6: bigint): string | null {
  if (ipv6 >> BIGINT_THIRTY_TWO === BIGINT_FFFF) {
    return intToIpv4(Number(ipv6 & BIGINT_IPV4_MASK));
  }
  return null;
}

/** Detect octal, hex, shorthand (`127.1`), or integer (`2852039166`) IPv4-like strings. */
export function isNonCanonicalIpv4Like(hostWithoutTrailingDot: string): boolean {
  if (!hostWithoutTrailingDot) {
    return false;
  }
  const labels = hostWithoutTrailingDot.split(".");
  return labels.every((label) => /^(?:\d+|0x[0-9a-f]+)$/i.test(label));
}

export function isValidHostnameSyntax(host: string): boolean {
  if (!host || host.length > 253 || host.includes("..")) {
    return false;
  }
  const withoutTrailingDot = stripSingleTrailingDot(host);
  if (!withoutTrailingDot || !/^[a-z0-9.-]+$/i.test(withoutTrailingDot)) {
    return false;
  }

  const labels = withoutTrailingDot.split(".");
  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || label.startsWith("-") || label.endsWith("-")) {
      return false;
    }
  }

  const lastLabel = labels[labels.length - 1]!;
  if (/^\d+$/.test(lastLabel)) {
    return false;
  }

  return true;
}

function isIpv6InPrefix(ip: bigint, network: bigint, prefixBits: number): boolean {
  const shift = BigInt(128 - prefixBits);
  return ip >> shift === network >> shift;
}

function isIpv4InCidr(ip: string, cidr: string): boolean {
  const parts = cidr.split("/");
  if (parts.length > 2) {
    return false;
  }
  const [network, prefixRaw] = parts;
  if (!network) {
    return false;
  }
  if (prefixRaw !== undefined && !/^\d+$/.test(prefixRaw)) {
    return false;
  }
  const prefix = prefixRaw !== undefined ? Number(prefixRaw) : 32;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }

  const ipInt = parseStrictIpv4ToInt(ip);
  const networkInt = parseStrictIpv4ToInt(network);
  if (ipInt == null || networkInt == null) {
    return false;
  }

  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (networkInt & mask);
}

const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [number, number]> = [
  [parseStrictIpv4ToInt("0.0.0.0")!, parseStrictIpv4ToInt("0.255.255.255")!],
  [parseStrictIpv4ToInt("10.0.0.0")!, parseStrictIpv4ToInt("10.255.255.255")!],
  [parseStrictIpv4ToInt("100.64.0.0")!, parseStrictIpv4ToInt("100.127.255.255")!],
  [parseStrictIpv4ToInt("127.0.0.0")!, parseStrictIpv4ToInt("127.255.255.255")!],
  [parseStrictIpv4ToInt("169.254.0.0")!, parseStrictIpv4ToInt("169.254.255.255")!],
  [parseStrictIpv4ToInt("172.16.0.0")!, parseStrictIpv4ToInt("172.31.255.255")!],
  [parseStrictIpv4ToInt("192.168.0.0")!, parseStrictIpv4ToInt("192.168.255.255")!],
  [parseStrictIpv4ToInt("224.0.0.0")!, parseStrictIpv4ToInt("239.255.255.255")!],
  [parseStrictIpv4ToInt("240.0.0.0")!, parseStrictIpv4ToInt("255.255.255.255")!],
];

function isBlockedIpv4(ip: string): boolean {
  if (ip === METADATA_IPV4) {
    return true;
  }

  const ipInt = parseStrictIpv4ToInt(ip);
  if (ipInt == null) {
    return true;
  }

  return BLOCKED_IPV4_RANGES.some(([start, end]) => ipInt >= start && ipInt <= end);
}

const BLOCKED_IPV6_PREFIXES: ReadonlyArray<readonly [bigint, number]> = [
  [BIGINT_ZERO, 128], // ::/128 unspecified
  [BIGINT_ONE, 128], // ::1/128 loopback
  [BIGINT_ZERO, 96], // ::/96 deprecated IPv4-compatible
  [parseIpv6ToBigInt("fe80::")!, 10], // fe80::/10 link-local
  [parseIpv6ToBigInt("fc00::")!, 7], // fc00::/7 ULA
  [parseIpv6ToBigInt("ff00::")!, 8], // ff00::/8 multicast
  [parseIpv6ToBigInt("64:ff9b::")!, 96], // 64:ff9b::/96 NAT64
  [parseIpv6ToBigInt("100::")!, 64], // 100::/64 discard-only
];

function isBlockedIpv6BigInt(ip: bigint): boolean {
  return BLOCKED_IPV6_PREFIXES.some(([network, prefix]) => isIpv6InPrefix(ip, network, prefix));
}

function isAllowedByCidr(ip: string, allowedCidrs: string[]): boolean {
  if (allowedCidrs.length === 0) {
    return false;
  }

  return allowedCidrs.some((cidr) => isIpv4InCidr(ip, cidr));
}

/** RFC1918 gateway addresses only. Loopback, link-local, CGNAT, and public IPs are rejected. */
export function isAcceptableDockerHostGateway(ip: string): boolean {
  const ipInt = parseStrictIpv4ToInt(ip.trim());
  if (ipInt == null) {
    return false;
  }

  const ranges: Array<[number, number]> = [
    [parseStrictIpv4ToInt("10.0.0.0")!, parseStrictIpv4ToInt("10.255.255.255")!],
    [parseStrictIpv4ToInt("172.16.0.0")!, parseStrictIpv4ToInt("172.31.255.255")!],
    [parseStrictIpv4ToInt("192.168.0.0")!, parseStrictIpv4ToInt("192.168.255.255")!],
  ];

  return ranges.some(([start, end]) => ipInt >= start && ipInt <= end);
}

/** Validate a resolved IP address against blocked ranges and optional allowlist. */
export function validateResolvedIp(
  ip: string,
  policy: SshTargetPolicy = DEFAULT_SSH_TARGET_POLICY,
): string | null {
  const trimmed = ip.trim();
  if (!trimmed) {
    return "Resolved IP is empty";
  }

  if (isStrictIpv4(trimmed)) {
    if (isAllowedByCidr(trimmed, policy.allowedCidrs)) {
      return null;
    }

    if (isBlockedIpv4(trimmed)) {
      return "Resolved IP is not allowed";
    }

    return null;
  }

  if (trimmed.includes(":")) {
    const ipv6 = parseIpv6ToBigInt(trimmed);
    if (ipv6 === null) {
      return "Resolved IP is not valid";
    }

    const mappedIpv4 = extractMappedIpv4FromBigInt(ipv6);
    if (mappedIpv4) {
      if (isAllowedByCidr(mappedIpv4, policy.allowedCidrs)) {
        return null;
      }

      if (isBlockedIpv4(mappedIpv4)) {
        return "Resolved IP is not allowed";
      }

      return null;
    }

    if (isBlockedIpv6BigInt(ipv6)) {
      return "Resolved IP is not allowed";
    }

    return null;
  }

  return "Resolved IP is not valid";
}

export function validateSshHost(
  host: string,
  policy: SshTargetPolicy = DEFAULT_SSH_TARGET_POLICY,
): string | null {
  const trimmed = host.trim();
  if (!trimmed) {
    return "Host is required";
  }

  if (trimmed.length > 253) {
    return "Host is too long";
  }

  if (trimmed.includes(":")) {
    const ipv6 = parseIpv6ToBigInt(trimmed);
    if (ipv6 === null) {
      return "Host IP is not valid";
    }

    const mappedIpv4 = extractMappedIpv4FromBigInt(ipv6);
    if (mappedIpv4) {
      if (isAllowedByCidr(mappedIpv4, policy.allowedCidrs)) {
        return null;
      }

      if (isBlockedIpv4(mappedIpv4)) {
        return "Host IP is not allowed";
      }

      return null;
    }

    if (isBlockedIpv6BigInt(ipv6)) {
      return "Host IP is not allowed";
    }

    return null;
  }

  if (isStrictIpv4(trimmed)) {
    if (isAllowedByCidr(trimmed, policy.allowedCidrs)) {
      return null;
    }

    if (isBlockedIpv4(trimmed)) {
      return "Host IP is not allowed";
    }

    return null;
  }

  const normalized = trimmed.toLowerCase();
  if (normalized.includes("..")) {
    return "Host contains invalid characters";
  }

  const canonicalName = stripSingleTrailingDot(normalized);
  if (!canonicalName) {
    return "Host is required";
  }

  if (isNonCanonicalIpv4Like(canonicalName)) {
    return "Host IP is not allowed";
  }

  if (isDockerHostAlias(canonicalName)) {
    return policy.allowDockerHost ? null : "Host is not allowed";
  }

  if (BLOCKED_LITERAL_HOSTS.has(canonicalName)) {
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
