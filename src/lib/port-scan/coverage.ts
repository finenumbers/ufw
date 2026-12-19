import type { RuleAction, RuleDirection, RuleProtocol, UfwCoverage } from "@prisma/client";

import { ANYWHERE, normalizeAddress } from "@/lib/ufw/types";

export type CoverageRule = {
  action: RuleAction;
  direction?: RuleDirection | null;
  interface?: string | null;
  protocol: RuleProtocol | null;
  fromAddress?: string | null;
  toAddress?: string | null;
  toPort: string | null;
  fromPort: string | null;
  appName?: string | null;
  ipv6?: boolean;
  sortOrder?: number;
};

function normalizeProtocol(value: string): string {
  return value.trim().toLowerCase();
}

function protocolMatches(ruleProtocol: RuleProtocol | null, scanProtocol: string): boolean {
  if (!ruleProtocol || ruleProtocol === "ANY") {
    return true;
  }
  return ruleProtocol.toLowerCase() === normalizeProtocol(scanProtocol);
}

function parseSinglePortToken(token: string): number | null {
  if (!/^\d+$/.test(token)) {
    return null;
  }
  const value = Number(token);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    return null;
  }
  return value;
}

function portInField(field: string | null, port: number): boolean {
  if (!field?.trim()) {
    return true;
  }

  const parts = field.split(",");
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) {
      continue;
    }

    if (part.includes(":")) {
      const bounds = part.split(":");
      if (bounds.length !== 2) {
        continue;
      }
      const start = parseSinglePortToken(bounds[0]!.trim());
      const end = parseSinglePortToken(bounds[1]!.trim());
      if (start !== null && end !== null && start <= end && port >= start && port <= end) {
        return true;
      }
      continue;
    }

    const exact = parseSinglePortToken(part);
    if (exact !== null && exact === port) {
      return true;
    }
  }

  return false;
}

function isPublicSource(fromAddress: string | null | undefined): boolean {
  return normalizeAddress(fromAddress) === ANYWHERE;
}

function isPublicDestination(toAddress: string | null | undefined): boolean {
  if (!toAddress?.trim()) {
    return true;
  }
  return normalizeAddress(toAddress) === ANYWHERE;
}

function isInboundDirection(direction: RuleDirection | null | undefined): boolean {
  return direction === "IN" || direction == null;
}

/**
 * Checks whether a UFW rule applies globally to an external scan of (port, protocol, targetIpv6).
 * Rules scoped to an interface, app profile without resolved port, source port, specific target IP,
 * or opposite IP family cannot be assumed to cover arbitrary external traffic.
 */
function ruleMatchesExternalPort(
  rule: CoverageRule,
  port: number,
  protocol: string,
  targetIpv6: boolean,
): boolean {
  if (!isInboundDirection(rule.direction)) {
    return false;
  }

  if (rule.ipv6 !== undefined && Boolean(rule.ipv6) !== targetIpv6) {
    return false;
  }

  if (rule.interface?.trim()) {
    return false;
  }

  if (!isPublicSource(rule.fromAddress)) {
    return false;
  }

  if (!isPublicDestination(rule.toAddress)) {
    return false;
  }

  if (rule.fromPort?.trim()) {
    return false;
  }

  if (!protocolMatches(rule.protocol, protocol)) {
    return false;
  }

  if (rule.toPort?.trim()) {
    return portInField(rule.toPort, port);
  }

  if (rule.appName?.trim()) {
    return false;
  }

  return true;
}

export function computeUfwCoverage(
  port: number,
  protocol: string,
  rules: CoverageRule[],
  options?: { ufwActive?: boolean; targetIpv6?: boolean },
): UfwCoverage {
  if (options?.ufwActive === false) {
    return "UNKNOWN";
  }

  if (rules.length === 0) {
    return "UNKNOWN";
  }

  const targetIpv6 = options?.targetIpv6 ?? false;
  const ordered = rules
    .map((rule, index) => ({ rule, order: rule.sortOrder ?? index, index }))
    .sort((left, right) => left.order - right.order || left.index - right.index);

  for (const { rule } of ordered) {
    if (!ruleMatchesExternalPort(rule, port, protocol, targetIpv6)) {
      continue;
    }

    if (rule.action === "ALLOW" || rule.action === "LIMIT") {
      return "ALLOWED";
    }

    if (rule.action === "DENY" || rule.action === "REJECT") {
      return "DENIED";
    }
  }

  return "NOT_IN_UFW";
}

export function buildCoverageMap(
  openPorts: Array<{ port: number; protocol: string }>,
  rules: CoverageRule[],
  options?: { ufwActive?: boolean; targetIpv6?: boolean },
): Map<string, UfwCoverage> {
  const map = new Map<string, UfwCoverage>();

  for (const row of openPorts) {
    map.set(
      `${row.port}/${row.protocol}`,
      computeUfwCoverage(row.port, row.protocol, rules, options),
    );
  }

  return map;
}
