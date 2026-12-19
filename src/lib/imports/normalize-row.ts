import { importRuleRowSchema, type ImportRuleRow } from "@/lib/validations/import";

function readString(raw: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (value === undefined || value === null) {
      continue;
    }
    const text = String(value).trim();
    if (!text) {
      continue;
    }
    return text;
  }
  return undefined;
}

function readEnumString(raw: Record<string, unknown>, ...keys: string[]): string | undefined {
  const value = readString(raw, ...keys);
  return value ? value.toUpperCase() : undefined;
}

function readIpv6(raw: Record<string, unknown>): boolean | undefined {
  const value = raw.ipv6 ?? raw.IPv6;
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "true" || normalized === "yes" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "no" || normalized === "0") {
    return false;
  }
  throw new Error(`Invalid ipv6 value: "${String(value).trim()}"`);
}

export function normalizeImportRow(raw: Record<string, unknown>): ImportRuleRow {
  const action = readEnumString(raw, "action", "Action");
  if (!action) {
    throw new Error("Missing required 'action' field");
  }

  const mapped = {
    action,
    direction: readEnumString(raw, "direction", "Direction"),
    interface: readString(raw, "interface", "Interface"),
    protocol: readEnumString(raw, "protocol", "Protocol") as ImportRuleRow["protocol"],
    fromAddress: readString(raw, "fromAddress", "from", "From"),
    fromPort: readString(raw, "fromPort", "from port", "From Port"),
    toAddress: readString(raw, "toAddress", "to", "To"),
    toPort: readString(raw, "toPort", "port", "Port", "To Port"),
    appName: readString(raw, "appName", "app", "App"),
    logMode: readEnumString(raw, "logMode", "log", "Log") as ImportRuleRow["logMode"],
    ruleComment: readString(raw, "ruleComment", "comment", "Comment"),
    ipv6: readIpv6(raw),
    group: readString(raw, "group", "Group"),
    name: readString(raw, "name", "Name"),
    notes: readString(raw, "notes", "Notes"),
  };

  return importRuleRowSchema.parse(mapped);
}
