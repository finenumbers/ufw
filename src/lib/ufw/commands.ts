import { sanitizeRuleCoreForUfwCommand } from "@/lib/ufw/sanitize";
import { ANYWHERE, normalizeAddress, resolveProtocolForUfw } from "@/lib/ufw/types";
import type { RuleCore, UnifiedRuleRow } from "@/types/rule";

export class UfwRuleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UfwRuleValidationError";
  }
}

export function ipv6Wildcard(ipv6: boolean): string {
  return ipv6 ? "::/0" : "0.0.0.0/0";
}

export function isAnyAddress(address?: string | null): boolean {
  const normalized = normalizeAddress(address);
  return !normalized || normalized === ANYWHERE;
}

export function getSpecificAddress(address?: string | null): string | null {
  if (isAnyAddress(address)) return null;
  return normalizeAddress(address);
}

export function isIpv6Address(address: string): boolean {
  return address.includes(":");
}

export function resolveIpVersionForUfwCommand(core: RuleCore): boolean {
  const from = getSpecificAddress(core.fromAddress);
  const to = getSpecificAddress(core.toAddress);

  if (from) return isIpv6Address(from);
  if (to) return isIpv6Address(to);
  return core.ipv6;
}

function validatePortField(value: string | null | undefined, fieldLabel: string): string | null {
  if (!value?.trim()) {
    return null;
  }

  const trimmed = value.trim().toLowerCase();
  if (trimmed === "any" || trimmed === "anywhere" || trimmed === "all") {
    return `${fieldLabel}: leave empty for any port — do not type "${value.trim()}".`;
  }

  if (!/^\d+(:\d+)?(?:,\d+(?::\d+)?)*$/.test(trimmed)) {
    return `${fieldLabel}: must be a port or port range (e.g. 80 or 8000:8010).`;
  }

  for (const token of trimmed.split(",")) {
    if (token.includes(":")) {
      const [startRaw, endRaw] = token.split(":");
      const start = Number(startRaw);
      const end = Number(endRaw);
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 1 ||
        start > 65535 ||
        end < 1 ||
        end > 65535 ||
        start >= end
      ) {
        return `${fieldLabel}: port range "${token}" must have start < end between 1 and 65535.`;
      }
    } else {
      const port = Number(token);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return `${fieldLabel}: port "${token}" must be between 1 and 65535.`;
      }
    }
  }

  return null;
}

function hasMultiOrRangePort(value: string | null | undefined): boolean {
  const trimmed = value?.trim();
  return Boolean(trimmed && (trimmed.includes(":") || trimmed.includes(",")));
}

function portFieldIncludesPort(value: string, targetPort: number): boolean {
  for (const token of value.trim().split(",")) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    if (trimmed.includes(":")) {
      const [startRaw, endRaw] = trimmed.split(":");
      if (!/^\d+$/.test(startRaw ?? "") || !/^\d+$/.test(endRaw ?? "")) continue;
      const start = Number(startRaw);
      const end = Number(endRaw);
      if (start <= targetPort && targetPort <= end) {
        return true;
      }
    } else if (/^\d+$/.test(trimmed) && Number(trimmed) === targetPort) {
      return true;
    }
  }
  return false;
}

/** Whether a single rule matches inbound TCP traffic on `sshPort`. */
export function ruleMatchesInboundSshPort(core: RuleCore, sshPort: number): boolean {
  if (core.direction && core.direction !== "IN") {
    return false;
  }

  const proto = resolveProtocolForUfw(core.protocol);
  if (proto && proto !== "TCP") {
    return false;
  }

  const appName = core.appName?.trim().toLowerCase();
  if (appName) {
    if (appName === "openssh" && sshPort === 22) {
      return true;
    }
    return Boolean(core.toPort?.trim() && portFieldIncludesPort(core.toPort, sshPort));
  }

  if (!core.toPort?.trim()) {
    return true;
  }

  return portFieldIncludesPort(core.toPort, sshPort);
}

/** Whether a single rule allows inbound SSH access on `sshPort`. */
export function ruleAllowsInboundSsh(core: RuleCore, sshPort: number): boolean {
  return (
    (core.action === "ALLOW" || core.action === "LIMIT") &&
    ruleMatchesInboundSshPort(core, sshPort)
  );
}

/** Check whether an ordered list of active rule cores preserves inbound SSH access on `sshPort`. */
export function validateSshAccessPreservedForCores(
  cores: RuleCore[],
  sshPort: number,
): string | null {
  for (const core of cores) {
    if (!ruleMatchesInboundSshPort(core, sshPort)) {
      continue;
    }

    if (core.action === "ALLOW" || core.action === "LIMIT") {
      return null;
    }

    if (
      (core.action === "DENY" || core.action === "REJECT") &&
      !core.interface?.trim() &&
      !core.ipv6 &&
      isAnyAddress(core.fromAddress) &&
      isAnyAddress(core.toAddress)
    ) {
      return `SSH access on port ${sshPort}/tcp would be blocked by an earlier ${core.action} rule.`;
    }
  }

  return `SSH access on port ${sshPort}/tcp would be removed. Keep an inbound ALLOW or LIMIT rule covering port ${sshPort}.`;
}

export function validateSshAccessPreserved(
  rows: UnifiedRuleRow[],
  sshPort: number,
): string | null {
  const activeCores = [...rows]
    .filter((row) => !row.isDeleted)
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .map((row) => row.core);

  return validateSshAccessPreservedForCores(activeCores, sshPort);
}

export function validateRuleCoreForUfw(core: RuleCore): string | null {
  const fromPortError = validatePortField(core.fromPort, "From Port");
  if (fromPortError) {
    return fromPortError;
  }

  const toPortError = validatePortField(core.toPort, "To Port");
  if (toPortError) {
    return toPortError;
  }

  const protocol = resolveProtocolForUfw(core.protocol);
  const usingApp = Boolean(core.appName?.trim());
  if (
    (hasMultiOrRangePort(core.fromPort) || (!usingApp && hasMultiOrRangePort(core.toPort))) &&
    protocol !== "TCP" &&
    protocol !== "UDP"
  ) {
    return "Port ranges and comma-separated ports require protocol TCP or UDP.";
  }

  if (core.direction === "ROUTE" && core.interface?.trim()) {
    return "ROUTE rules with a single interface are not supported; set direction to IN or OUT, or clear the interface.";
  }

  const from = getSpecificAddress(core.fromAddress);
  const to = getSpecificAddress(core.toAddress);

  if (from && to && isIpv6Address(from) !== isIpv6Address(to)) {
    return "From and To must use the same IP version (both IPv4 or both IPv6).";
  }

  if (from && isIpv6Address(from) !== core.ipv6) {
    return core.ipv6
      ? "From uses an IPv4 address. Set IPv6 to no or change From to an IPv6 address."
      : "From uses an IPv6 address. Set IPv6 to yes or change From to an IPv4 address.";
  }

  if (to && isIpv6Address(to) !== core.ipv6) {
    return core.ipv6
      ? "To uses an IPv4 address. Set IPv6 to no or change To to an IPv6 address."
      : "To uses an IPv6 address. Set IPv6 to yes or change To to an IPv4 address.";
  }

  return null;
}

export function validateRulesForUfwApply(rows: UnifiedRuleRow[]): string | null {
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row.isDeleted) continue;

    const error = validateRuleCoreForUfw(row.core);
    if (error) {
      const label =
        row.ui.name?.trim() ||
        row.core.fromAddress ||
        row.core.toPort ||
        `row ${index + 1}`;
      return `Rule "${label}": ${error}`;
    }
  }

  return null;
}

export function syncIpv6FlagWithAddresses(core: RuleCore): RuleCore {
  const from = getSpecificAddress(core.fromAddress);
  const to = getSpecificAddress(core.toAddress);

  if (from) {
    return { ...core, ipv6: isIpv6Address(from) };
  }

  if (to) {
    return { ...core, ipv6: isIpv6Address(to) };
  }

  return core;
}

export function resolveAddressForUfwCommand(
  address: string | null | undefined,
  ipv6: boolean,
): string {
  if (isAnyAddress(address)) {
    return ipv6Wildcard(ipv6);
  }

  return normalizeAddress(address)!;
}

function buildUfwRuleSpecParts(core: RuleCore): string[] {
  sanitizeRuleCoreForUfwCommand(core);

  const validationError = validateRuleCoreForUfw(core);
  if (validationError) {
    throw new UfwRuleValidationError(validationError);
  }

  const ipv6 = resolveIpVersionForUfwCommand(core);
  const isRoute = core.direction === "ROUTE";
  const protocol = resolveProtocolForUfw(core.protocol);
  const iface = core.interface?.trim() || null;
  const appName = core.appName?.trim() || null;
  const fromPort = core.fromPort?.trim() || null;
  const toPort = core.toPort?.trim() || null;
  const ruleComment = core.ruleComment?.trim() || null;

  const parts: string[] = [core.action.toLowerCase()];

  if (!isRoute) {
    const direction = core.direction ?? (iface ? "IN" : null);
    if (direction) {
      parts.push(direction.toLowerCase());
    }
    if (iface) {
      parts.push("on", iface);
    }
  }

  if (core.logMode === "LOG") {
    parts.push("log");
  } else if (core.logMode === "LOG_ALL") {
    parts.push("log-all");
  }

  parts.push("from", resolveAddressForUfwCommand(core.fromAddress, ipv6));

  if (fromPort) {
    parts.push("port", fromPort);
  }

  parts.push("to", resolveAddressForUfwCommand(core.toAddress, ipv6));

  if (appName) {
    parts.push("app", `"${appName}"`);
  } else if (toPort) {
    if (protocol) {
      parts.push("port", toPort, "proto", protocol.toLowerCase());
    } else {
      parts.push("port", toPort);
    }
  } else if (protocol) {
    parts.push("proto", protocol.toLowerCase());
  }

  if (ruleComment) {
    parts.push("comment", `'${ruleComment.replace(/'/g, `'\\''`)}'`);
  }

  return parts;
}

export function buildUfwAddCommand(core: RuleCore): string {
  const isRoute = core.direction === "ROUTE";
  const spec = buildUfwRuleSpecParts(core);
  return isRoute ? `ufw route ${spec.join(" ")}` : `ufw ${spec.join(" ")}`;
}

export function buildUfwInsertCommand(position: number, core: RuleCore): string {
  if (!Number.isInteger(position) || position < 1) {
    throw new UfwRuleValidationError(`Invalid insert position: ${position}`);
  }
  const isRoute = core.direction === "ROUTE";
  const spec = buildUfwRuleSpecParts(core);
  return isRoute
    ? `ufw route insert ${position} ${spec.join(" ")}`
    : `ufw insert ${position} ${spec.join(" ")}`;
}

export function buildUfwDeleteCommand(ruleNumber: number): string {
  return `ufw --force delete ${ruleNumber}`;
}

export const UFW_COMMANDS = {
  checkInstalled:
    "([ -x /usr/sbin/ufw ] || [ -x /sbin/ufw ] || command -v ufw >/dev/null 2>&1) && echo installed || echo missing",
  version: "ufw version 2>&1",
  statusVerbose: "ufw status verbose 2>&1",
  statusNumbered: "ufw status numbered 2>&1",
  installDebian:
    "DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y ufw",
  enable: "ufw --force enable",
  reload: "ufw reload",
};

export function buildAllowSshCommand(port: number): string {
  return `ufw allow ${port}/tcp`;
}
