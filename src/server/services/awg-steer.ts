import dns from "node:dns/promises";

import {
  assertAwgConnectAllowed,
  awgDestinationBlockReason,
  AwgPolicyError,
  canonicalIpv4,
  ipv4CoveredByAllowedIps,
  isIpv4,
  validateAwgHost,
} from "@/lib/awg/policy";
import { readContainerRoutes } from "@/lib/ssh/docker-host-gateway";
import { db } from "@/lib/db";
import {
  awgHelperRequest,
  type AwgHelperStatus,
} from "@/server/services/awg-helper-client";

const CONFIG_ID = "default";

export async function steerAwgDestinationUnlocked(host: string): Promise<string> {
  const row = await db.amneziaWgConfig.findUnique({ where: { id: CONFIG_ID } });
  if (!row) {
    throw new Error("Upload an AmneziaWG config before using it for a node");
  }
  if (!row.enabled) {
    throw new Error("AmneziaWG is down");
  }

  const status = await awgHelperRequest<AwgHelperStatus>({ cmd: "status" });
  const ip = await resolveAwgIp(host, row);
  const ensured = await awgHelperRequest<{ ip: string; routeGet: string }>({
    cmd: "ensure-route",
    ip,
    host: host.trim(),
  });
  assertAwgConnectAllowed(status.up, ensured.routeGet);
  const canonical = canonicalIpv4(ensured.ip);
  if (!canonical) {
    throw new AwgPolicyError("AmneziaWG destinations must be IPv4");
  }
  return canonical;
}

export async function resolveAwgIp(
  host: string,
  row: {
    endpointHost: string;
    address: string;
    allowedIps: string;
  },
): Promise<string> {
  const trimmedHost = host.trim();
  const hostError = validateAwgHost(trimmedHost);
  if (hostError) {
    throw new AwgPolicyError(hostError);
  }
  if (trimmedHost.toLowerCase() === row.endpointHost.trim().toLowerCase()) {
    throw new AwgPolicyError("Use the node address inside the VPN, not the Amnezia endpoint");
  }

  const rawIp = isIpv4(trimmedHost)
    ? trimmedHost
    : (await dns.lookup(trimmedHost, { family: 4 })).address;
  const ip = canonicalIpv4(rawIp);
  if (!ip) {
    throw new AwgPolicyError("AmneziaWG destinations must be IPv4");
  }

  const endpointTrimmed = row.endpointHost.trim();
  const endpointIps = isIpv4(endpointTrimmed)
    ? [endpointTrimmed]
    : (await dns.lookup(endpointTrimmed, { family: 4, all: true })).map((entry) => entry.address);

  const routes = await readContainerRoutes();
  const blocked = awgDestinationBlockReason(ip, {
    endpointIps,
    tunnelAddress: row.address,
    containerCidrs: routes.connectedSubnets,
  });
  if (blocked) {
    throw new AwgPolicyError(blocked);
  }
  if (!ipv4CoveredByAllowedIps(ip, row.allowedIps)) {
    throw new AwgPolicyError("This address is outside the AmneziaWG AllowedIPs");
  }
  return ip;
}
