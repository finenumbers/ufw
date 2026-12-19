import type { LogMode, RuleAction, RuleDirection } from "@prisma/client";
import type { RuleCore } from "@/types/rule";
import type { ParsedRemoteRule } from "@/types/ufw";
import { isValidIpOrCidr } from "@/lib/ufw/sanitize";
import {
  normalizeAction,
  normalizeAddress,
  normalizeDirection,
  normalizeLogMode,
  normalizePort,
  normalizeProtocol,
} from "@/lib/ufw/types";
import { computeFingerprint } from "@/lib/ufw/fingerprint";

export function readUfwStatusLine(rawStatus: string): "active" | "inactive" | null {
  if (!rawStatus) return null;

  for (const line of rawStatus.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("Status:")) continue;
    if (/^Status:\s*inactive\b/i.test(trimmed)) return "inactive";
    if (/^Status:\s*active\b/i.test(trimmed)) return "active";
    return null;
  }

  return null;
}

function stripRuleNumber(trimmed: string): { number?: number; content: string } {
  const match = trimmed.match(/^\[\s*(\d+)\]\s*(.+)$/);
  if (match) {
    return { number: parseInt(match[1], 10), content: match[2].trim() };
  }
  return { content: trimmed };
}

function splitToActionFrom(content: string): {
  destination: string;
  action: RuleAction;
  tail: string;
} | null {
  const match = content.match(/^(.+?)\s+(ALLOW|DENY|REJECT|LIMIT)(?:\s+(.*))?$/);
  if (!match) return null;

  return {
    destination: match[1].trim(),
    action: normalizeAction(match[2]),
    tail: (match[3] ?? "").trim(),
  };
}

function parseActionTail(tail: string): {
  logMode: LogMode;
  direction: RuleDirection;
  source: string;
} {
  let remaining = tail;
  let logMode: LogMode = "NONE";
  let direction: RuleDirection = "IN";

  const logMatch = remaining.match(/^(LOG(?:-ALL)?)\s+(.*)$/i);
  if (logMatch) {
    logMode = normalizeLogMode(logMatch[1]);
    remaining = logMatch[2].trim();
  }

  const dirMatch = remaining.match(/^(IN|OUT|FWD)\s+(.*)$/);
  if (dirMatch) {
    direction = normalizeDirection(dirMatch[1]) ?? "IN";
    remaining = dirMatch[2].trim();
  }

  const trailingLogMatch = remaining.match(/^(.+?)\s+\((log(?:-all)?)\)\s*$/i);
  if (trailingLogMatch) {
    logMode = normalizeLogMode(trailingLogMatch[2]);
    remaining = trailingLogMatch[1].trim();
  }

  return {
    logMode,
    direction,
    source: remaining || normalizeAddress("anywhere")!,
  };
}

function isBarePortToken(value: string): boolean {
  return /^\d+(?::\d+)?(?:,\d+(?::\d+)?)*$/.test(value);
}

function isAnywhereToken(value: string): boolean {
  const lower = value.trim().toLowerCase();
  return lower === "anywhere" || lower === "any";
}

function looksLikeNetworkAddress(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return isValidIpOrCidr(trimmed);
}

function extractInterfaceSuffix(value: string): {
  body: string;
  interface: string | null;
} {
  const suffixMatch = value.match(/^(.+?)\s+on\s+(\S+)$/i);
  if (suffixMatch) {
    return { body: suffixMatch[1].trim(), interface: suffixMatch[2].trim() };
  }

  const prefixMatch = value.match(/^on\s+(\S+)$/i);
  if (prefixMatch) {
    return { body: "anywhere", interface: prefixMatch[1].trim() };
  }

  return { body: value.trim(), interface: null };
}

function extractAppAnnotation(value: string): {
  body: string;
  appName: string | null;
} {
  const match = value.match(/^(.+?)\s+\(([^)]+)\)\s*$/);
  if (match) {
    return { body: match[1].trim(), appName: match[2].trim() };
  }
  return { body: value.trim(), appName: null };
}

function parsePortProtocolToken(token: string): {
  port: string | null;
  protocol: ReturnType<typeof normalizeProtocol>;
} | null {
  if (token.includes("/")) {
    const slashIdx = token.lastIndexOf("/");
    const portPart = token.slice(0, slashIdx);
    const protoPart = token.slice(slashIdx + 1);
    const protocol = normalizeProtocol(protoPart);
    if (protocol && isBarePortToken(portPart)) {
      return {
        port: normalizePort(portPart),
        protocol,
      };
    }
    return null;
  }

  if (token.includes(":")) {
    const colonIdx = token.indexOf(":");
    const first = token.slice(0, colonIdx);
    const second = token.slice(colonIdx + 1);
    const protocol = normalizeProtocol(second);
    if (isBarePortToken(first) && protocol) {
      return {
        port: normalizePort(first),
        protocol,
      };
    }
  }

  return null;
}

function parseAddressProtocolToken(token: string): {
  address: string;
  protocol: NonNullable<ReturnType<typeof normalizeProtocol>>;
} | null {
  const slashIdx = token.lastIndexOf("/");
  if (slashIdx <= 0) return null;

  const addrPart = token.slice(0, slashIdx);
  const protoPart = token.slice(slashIdx + 1);
  const protocol = normalizeProtocol(protoPart);
  if (!protocol) return null;

  if (isAnywhereToken(addrPart)) {
    return { address: normalizeAddress("anywhere")!, protocol };
  }

  if (looksLikeNetworkAddress(addrPart)) {
    return { address: normalizeAddress(addrPart)!, protocol };
  }

  return null;
}

function parseAddressAndPortPair(value: string): {
  address: string;
  port: string | null;
  protocol: ReturnType<typeof normalizeProtocol>;
  remainder: string | null;
} | null {
  const spaceMatch = value.match(/^(\S+)\s+(.+)$/);
  if (!spaceMatch) return null;

  const first = spaceMatch[1];
  const rest = spaceMatch[2].trim();
  if (!isAnywhereToken(first) && !looksLikeNetworkAddress(first)) {
    return null;
  }

  const address = normalizeAddress(first)!;
  const portProto = parsePortProtocolToken(rest);
  if (portProto) {
    return { address, port: portProto.port, protocol: portProto.protocol, remainder: null };
  }

  if (isBarePortToken(rest)) {
    return { address, port: normalizePort(rest), protocol: null, remainder: null };
  }

  return { address, port: null, protocol: null, remainder: rest };
}

function parseDestinationColumn(value: string) {
  let cleaned = value.replace(/\s*\(v6\)\s*/gi, "").trim();
  const { body: afterApp, appName: annotatedApp } = extractAppAnnotation(cleaned);
  cleaned = afterApp;

  const { body, interface: iface } = extractInterfaceSuffix(cleaned);
  cleaned = body;

  const addrPort = parseAddressAndPortPair(cleaned);
  if (addrPort) {
    if (addrPort.port !== null || addrPort.protocol !== null) {
      return {
        toAddress: addrPort.address,
        toPort: addrPort.port,
        protocol: addrPort.protocol,
        appName: annotatedApp,
        interface: iface,
      };
    }
    if (addrPort.remainder) {
      return {
        toAddress: addrPort.address,
        toPort: null as string | null,
        protocol: null as ReturnType<typeof normalizeProtocol>,
        appName: annotatedApp ?? addrPort.remainder,
        interface: iface,
      };
    }
  }

  const portProto = parsePortProtocolToken(cleaned);
  if (portProto) {
    return {
      toAddress: null as string | null,
      toPort: portProto.port,
      protocol: portProto.protocol,
      appName: annotatedApp,
      interface: iface,
    };
  }

  const addrProto = parseAddressProtocolToken(cleaned);
  if (addrProto) {
    return {
      toAddress: addrProto.address,
      toPort: null as string | null,
      protocol: addrProto.protocol,
      appName: annotatedApp,
      interface: iface,
    };
  }

  if (cleaned.includes("/") && looksLikeNetworkAddress(cleaned)) {
    return {
      toAddress: normalizeAddress(cleaned),
      toPort: null as string | null,
      protocol: null as ReturnType<typeof normalizeProtocol>,
      appName: annotatedApp,
      interface: iface,
    };
  }

  if (isAnywhereToken(cleaned)) {
    return {
      toAddress: normalizeAddress("anywhere"),
      toPort: null as string | null,
      protocol: null as ReturnType<typeof normalizeProtocol>,
      appName: annotatedApp,
      interface: iface,
    };
  }

  if (isBarePortToken(cleaned)) {
    return {
      toAddress: null as string | null,
      toPort: normalizePort(cleaned),
      protocol: null as ReturnType<typeof normalizeProtocol>,
      appName: annotatedApp,
      interface: iface,
    };
  }

  if (looksLikeNetworkAddress(cleaned)) {
    return {
      toAddress: normalizeAddress(cleaned),
      toPort: null as string | null,
      protocol: null as ReturnType<typeof normalizeProtocol>,
      appName: annotatedApp,
      interface: iface,
    };
  }

  return {
    toAddress: null as string | null,
    toPort: null as string | null,
    protocol: null as ReturnType<typeof normalizeProtocol>,
    appName: annotatedApp ?? cleaned,
    interface: iface,
  };
}

function parseSourceColumn(value: string) {
  let cleaned = value.replace(/\s*\(v6\)\s*/gi, "").trim();
  const { body, interface: iface } = extractInterfaceSuffix(cleaned);
  cleaned = body;

  let fromAddress: string | null = null;
  let fromPort: string | null = null;
  let toAddress: string | null = null;
  let protocol: ReturnType<typeof normalizeProtocol> = null;

  const fromMatch = cleaned.match(/^from\s+(\S+)/i);
  if (fromMatch) {
    fromAddress = normalizeAddress(fromMatch[1]);
    const toMatch = cleaned.match(/\bto\s+(\S+)/i);
    if (toMatch) toAddress = normalizeAddress(toMatch[1]);
    const portMatch = cleaned.match(/\bport\s+(\S+)/i);
    if (portMatch) fromPort = normalizePort(portMatch[1]);
    const protoMatch = cleaned.match(/\bproto\s+(\S+)/i);
    if (protoMatch) protocol = normalizeProtocol(protoMatch[1]);
    return { fromAddress, fromPort, toAddress, protocol, interface: iface };
  }

  const addrPort = parseAddressAndPortPair(cleaned);
  if (addrPort && (addrPort.port !== null || addrPort.protocol !== null)) {
    return {
      fromAddress: addrPort.address,
      fromPort: addrPort.port,
      toAddress: null,
      protocol: addrPort.protocol,
      interface: iface,
    };
  }

  const addrProto = parseAddressProtocolToken(cleaned);
  if (addrProto) {
    return {
      fromAddress: addrProto.address,
      fromPort: null,
      toAddress: null,
      protocol: addrProto.protocol,
      interface: iface,
    };
  }

  const portProto = parsePortProtocolToken(cleaned);
  if (portProto) {
    return {
      fromAddress: normalizeAddress("anywhere"),
      fromPort: portProto.port,
      toAddress: null,
      protocol: portProto.protocol,
      interface: iface,
    };
  }

  fromAddress = normalizeAddress(cleaned);
  return { fromAddress, fromPort, toAddress, protocol, interface: iface };
}

function resolveInterface(
  direction: RuleDirection,
  destinationFields: ReturnType<typeof parseDestinationColumn>,
  sourceFields: ReturnType<typeof parseSourceColumn>,
): string | null {
  if (direction === "OUT" || direction === "ROUTE") {
    return sourceFields.interface ?? destinationFields.interface;
  }
  return destinationFields.interface ?? sourceFields.interface;
}

function isUfwHeaderLine(trimmed: string): boolean {
  return (
    !trimmed ||
    trimmed.startsWith("Status:") ||
    trimmed.startsWith("Logging:") ||
    trimmed.startsWith("Default:") ||
    trimmed.startsWith("New profiles:") ||
    trimmed.startsWith("To ") ||
    trimmed.startsWith("--")
  );
}

function parseRuleLine(
  line: string,
  ruleNumber?: number,
): ParsedRemoteRule | null {
  const trimmed = line.trim();
  if (isUfwHeaderLine(trimmed)) {
    return null;
  }

  const { number, content: numberedContent } = stripRuleNumber(trimmed);
  const numberResolved = ruleNumber ?? number;

  let ruleComment: string | null = null;
  let content = numberedContent;
  const commentMatch = content.match(/\s+#\s*(.+)$/);
  if (commentMatch) {
    ruleComment = commentMatch[1].trim();
    content = content.slice(0, commentMatch.index).trim();
  }

  const ipv6 = content.toLowerCase().includes("(v6)");

  const split = splitToActionFrom(content);
  if (!split) return null;

  const { logMode, direction, source } = parseActionTail(split.tail);
  const destinationFields = parseDestinationColumn(split.destination);
  const sourceFields = parseSourceColumn(source);

  const core: RuleCore = {
    action: split.action,
    direction,
    interface: resolveInterface(direction, destinationFields, sourceFields),
    protocol: destinationFields.protocol ?? sourceFields.protocol,
    fromAddress: sourceFields.fromAddress ?? normalizeAddress("anywhere"),
    fromPort: sourceFields.fromPort,
    toAddress:
      sourceFields.toAddress ??
      destinationFields.toAddress ??
      normalizeAddress("anywhere"),
    toPort: destinationFields.toPort,
    appName: destinationFields.appName,
    logMode,
    ruleComment,
    ipv6,
  };

  return {
    ruleNumber: numberResolved,
    rawLine: trimmed,
    core,
    fingerprint: computeFingerprint(core),
  };
}

export function parseNumberedRules(rawStatus: string): ParsedRemoteRule[] {
  const lines = rawStatus.split(/\r?\n/);
  const rules: ParsedRemoteRule[] = [];
  let inRules = false;
  let sawHeader = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("To ") && trimmed.includes("Action")) {
      inRules = true;
      sawHeader = true;
      continue;
    }
    if (!inRules) continue;

    const parsed = parseRuleLine(line);
    if (parsed) rules.push(parsed);
  }

  if (!sawHeader && rules.length === 0) {
    for (const line of lines) {
      const parsed = parseRuleLine(line);
      if (parsed) rules.push(parsed);
    }
  }

  return rules;
}

export function parseUfwStatusAndRules(rawStatus: string): {
  installed: boolean;
  active: boolean;
  rules: ParsedRemoteRule[];
} {
  const kind = readUfwStatusLine(rawStatus);
  if (kind !== "active" && kind !== "inactive") {
    return { installed: false, active: false, rules: [] };
  }

  return {
    installed: true,
    active: kind === "active",
    rules: kind === "active" ? parseNumberedRules(rawStatus) : [],
  };
}
