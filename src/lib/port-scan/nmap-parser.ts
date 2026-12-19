import type { NmapEnrichmentRow } from "@/types/port-scan";

function unescapeXmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (full, entity: string) => {
      const lower = entity.toLowerCase();
      if (lower === "amp") return "&";
      if (lower === "lt") return "<";
      if (lower === "gt") return ">";
      if (lower === "quot") return '"';
      if (lower === "apos") return "'";
      if (lower.startsWith("#x")) {
        const code = Number.parseInt(lower.slice(2), 16);
        return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : full;
      }
      if (lower.startsWith("#")) {
        const code = Number.parseInt(lower.slice(1), 10);
        return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : full;
      }
      return full;
    },
  );
}

function readTag(block: string, tag: string): string | null {
  const pattern = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
  const match = block.match(pattern);
  if (!match?.[1]) return null;
  const decoded = unescapeXmlEntities(match[1]).trim();
  return decoded || null;
}

function readAttr(block: string, attr: string): string | null {
  const pattern = new RegExp(`(?:^|\\s)${attr}="([^"]*)"`, "i");
  const match = block.match(pattern);
  if (!match?.[1]) return null;
  const decoded = unescapeXmlEntities(match[1]).trim();
  return decoded || null;
}

export function parseNmapXmlOutput(xml: string): NmapEnrichmentRow[] {
  const rows: NmapEnrichmentRow[] = [];
  const portBlocks = xml.match(/<port\b[\s\S]*?<\/port>/gi) ?? [];

  for (const block of portBlocks) {
    const portTag = block.match(/<port\b[^>]*>/i)?.[0] ?? "";
    const portId = readAttr(portTag, "portid");
    const port = portId ? Number.parseInt(portId, 10) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      continue;
    }

    const protocol = (readAttr(portTag, "protocol") ?? "tcp").toLowerCase();
    const stateBlock = block.match(/<state\b[\s\S]*?\/>|<state\b[\s\S]*?<\/state>/i)?.[0] ?? "";
    const state = readAttr(stateBlock, "state") ?? "open";

    const serviceBlock =
      block.match(/<service\b[\s\S]*?\/>|<service\b[\s\S]*?<\/service>/i)?.[0] ?? "";
    const serviceName = readAttr(serviceBlock, "name");
    const product = readAttr(serviceBlock, "product");
    const version = readAttr(serviceBlock, "version");
    const extrainfo = readAttr(serviceBlock, "extrainfo");
    const cpe = readTag(block, "cpe");

    rows.push({
      port,
      protocol,
      state,
      serviceName,
      product,
      version,
      banner: extrainfo,
      cpe,
      raw: block,
    });
  }

  return rows.sort((left, right) => left.port - right.port);
}
