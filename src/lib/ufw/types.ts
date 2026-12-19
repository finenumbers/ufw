import type { LogMode, RuleAction, RuleDirection, RuleProtocol } from "@prisma/client";

import { isStrictIpv4, parseIpv6ToBigInt } from "@/lib/validations/ssh-host";

export const ANYWHERE = "any";

const BIGINT_ZERO = BigInt(0);
const BIGINT_MASK_16 = BigInt(0xffff);

function formatIpv6Compressed(value: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i -= 1) {
    groups.push(Number((value >> BigInt(i * 16)) & BIGINT_MASK_16));
  }

  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  if (bestLen < 2) {
    return groups.map((group) => group.toString(16)).join(":");
  }

  const left = groups
    .slice(0, bestStart)
    .map((group) => group.toString(16))
    .join(":");
  const right = groups
    .slice(bestStart + bestLen)
    .map((group) => group.toString(16))
    .join(":");
  return `${left}::${right}`;
}

function emptyToNull(value?: string | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function normalizeAddress(value?: string | null): string | null {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed) return null;
  if (
    trimmed === "anywhere" ||
    trimmed === "any" ||
    trimmed === "all" ||
    trimmed === "0.0.0.0/0" ||
    trimmed === "::/0"
  ) {
    return ANYWHERE;
  }

  const slashIdx = trimmed.indexOf("/");
  const addrPart = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
  const prefixRaw = slashIdx === -1 ? null : trimmed.slice(slashIdx + 1);

  if (isStrictIpv4(addrPart)) {
    if (prefixRaw === "0" && addrPart === "0.0.0.0") {
      return ANYWHERE;
    }
    if (prefixRaw === "32" || prefixRaw === null) {
      return addrPart;
    }
    return `${addrPart}/${prefixRaw}`;
  }

  if (addrPart.includes(":")) {
    const ipv6 = parseIpv6ToBigInt(addrPart);
    if (ipv6 !== null) {
      if (prefixRaw === "0" && ipv6 === BIGINT_ZERO) {
        return ANYWHERE;
      }
      const compressed = formatIpv6Compressed(ipv6);
      if (prefixRaw === "128" || prefixRaw === null) {
        return compressed;
      }
      return `${compressed}/${prefixRaw}`;
    }
  }

  return trimmed;
}

export function normalizePort(value?: string | null): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

export function normalizeProtocol(value?: string | null): RuleProtocol | null {
  if (!value) return null;
  const upper = value.trim().toUpperCase();
  if (upper === "TCP" || upper === "UDP" || upper === "ICMP" || upper === "ANY") {
    return upper;
  }
  return null;
}

/** UFW has no `proto any`; ANY means omit protocol and match all protocols on the port/rule. */
export function resolveProtocolForUfw(
  protocol: RuleProtocol | null | undefined,
): Exclude<RuleProtocol, "ANY"> | null {
  if (!protocol || protocol === "ANY") {
    return null;
  }
  return protocol;
}

export function normalizeAction(value: string): RuleAction {
  const upper = value.trim().toUpperCase();
  if (upper === "ALLOW" || upper === "DENY" || upper === "REJECT" || upper === "LIMIT") {
    return upper;
  }
  return "ALLOW";
}

export function normalizeDirection(value?: string | null): RuleDirection | null {
  if (!value) return null;
  const upper = value.trim().toUpperCase();
  if (upper === "FWD") return "ROUTE";
  if (upper === "IN" || upper === "OUT" || upper === "ROUTE") {
    return upper;
  }
  return null;
}

export function normalizeLogMode(value?: string | null): LogMode {
  if (!value) return "NONE";
  const upper = value.trim().toUpperCase();
  if (upper === "LOG") return "LOG";
  if (upper === "LOG_ALL" || upper === "LOG-ALL") return "LOG_ALL";
  return "NONE";
}

export type CanonicalRuleCore = {
  action: RuleAction;
  direction: RuleDirection;
  interface: string | null;
  protocol: RuleProtocol | null;
  fromAddress: string;
  fromPort: string | null;
  toAddress: string;
  toPort: string | null;
  appName: string | null;
  logMode: LogMode;
  ruleComment: string | null;
  ipv6: boolean;
};

export function toCanonicalCore(
  core: import("@/types/rule").RuleCore,
): CanonicalRuleCore {
  return {
    action: core.action,
    direction: core.direction ?? "IN",
    interface: emptyToNull(core.interface),
    protocol: resolveProtocolForUfw(core.protocol),
    fromAddress: normalizeAddress(core.fromAddress) ?? ANYWHERE,
    fromPort: normalizePort(core.fromPort),
    toAddress: normalizeAddress(core.toAddress) ?? ANYWHERE,
    toPort: normalizePort(core.toPort),
    appName: emptyToNull(core.appName)?.toLowerCase() ?? null,
    logMode: core.logMode ?? "NONE",
    ruleComment: emptyToNull(core.ruleComment),
    ipv6: core.ipv6 ?? false,
  };
}
