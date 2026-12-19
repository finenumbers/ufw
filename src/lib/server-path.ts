export function encodeServerPathSegment(value: string): string {
  return encodeURIComponent(value);
}

export function decodeServerPathSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function getServerPath(serverId: string, suffix = ""): string {
  const base = `/servers/${encodeServerPathSegment(serverId)}`;
  return suffix ? `${base}${suffix}` : base;
}

export function isServerPathActive(pathname: string, serverId: string): boolean {
  const base = getServerPath(serverId);
  return pathname === base || pathname.startsWith(`${base}/`);
}

export function formatServerEndpoint(
  host: string,
  port: number,
  options?: { omitDefaultPort?: boolean },
): string {
  const trimmed = host.trim();
  if (options?.omitDefaultPort && port === 22) {
    return trimmed;
  }
  const isIpv6 = trimmed.includes(":") && !trimmed.startsWith("[");
  return isIpv6 ? `[${trimmed}]:${port}` : `${trimmed}:${port}`;
}
