# Upgrade and rollback

## Upgrade (recommended)

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env up -d
```

The **migrate** service runs `prisma migrate deploy` automatically.

Verify:

```bash
./scripts/smoke-production.sh --env-file .env --ghcr --app-url "$APP_URL"
```

## Version notes

| Version | Migration | Notable changes |
|---------|-----------|-----------------|
| **v0.9.0** | Yes — removes legacy inventory tables | Legacy inventory UI removed |
| **v0.9.1** | No | Legacy cleanup, doc guardrails |
| **v0.9.2** | No | Apply sync fix, operation banner lifecycle, port scan off SSH queue, overlap guard |
| **v0.9.3** | No | Flexible rules Name column width |
| **v0.9.4** | No | Address overlap violet highlight, import overlap notice |
| **v0.9.5** | No | Enable UFW action, rules table i18n, host key apply guard, release CI gate |
| **v0.9.6** | No | Operation banner grace polling, stuck sync guard fix, terminal banner TTL |
| **v0.9.7** | No | ICMP reachability badges on server cards and sidebar |
| **v0.9.8** | No | Show ICMP latency for private and CGNAT servers; surface a badge when ping cannot run |
| **v0.9.9** | No | Per-address ICMP result: latency or Unreachable, red card and sidebar row |
| **v0.9.10** | No | Plain ping of the saved host; a missing ping binary no longer marks every server unreachable |
| **v0.9.11** | No | Keep ping in the image; removing libcap2-bin was deleting iputils-ping |
| **v0.9.12** | No | Ping probes skip reverse DNS, so a dead PTR no longer marks a live host unreachable |
| **v0.9.13** | No | TSPU restriction badge from cheburcheck, shown under the ping badge |
| **v0.9.14** | No | TSPU checks every 10 minutes; server cards show the host only |
| **v0.9.15** | No | Light blue server cards when TSPU-blocked; light red when ping fails |
| **v0.9.16** | No | Opt-in SSH to the Docker host via `host.docker.internal` |
| **v0.9.17** | No | Docker host SSH uses the container's own gateway, not docker0 |
| **v0.9.18** | Yes — AmneziaWG config | Optional AmneziaWG tunnel for opted-in nodes only. Recreate the app container with `NET_ADMIN` and `/dev/net/tun`. The default route stays direct |
| **v0.9.19** | No | TSPU restriction badge stays on the server dashboard and is no longer shown in the sidebar |
| **v0.9.21** | No | After a restart the only app instance takes the AmneziaWG tunnel instead of reporting that another instance holds it |
| **v0.9.22** | No | UFW sync for an AmneziaWG node uses the tunnel. The operation shows the connection error |
| **v0.9.23** | No | An AmneziaWG node stays reachable after its /32 route is already installed |
| **v0.9.24** | No | Sidebar server rows use the same blue and red fills as the dashboard cards |
| **v0.9.25** | No | The AmneziaWG page lists nodes routed through the tunnel and can remove their /32 |
| **v0.9.26** | No | Saving a node reports an AmneziaWG endpoint refusal, and that address is compared numerically |
| **v0.9.27** | No | UFW status is read in the C locale, and root runs ufw without sudo, so an active firewall is not reported as missing |
| **v0.9.28** | No | Docker containers use the `finenumbers-ufw-*` prefix (with a `ufw-app` DNS alias on `npm_proxy`), `naabu` downloads verify SHA256, and runtime dependencies receive security updates |
| **v0.10.0** | No | Upgraded to Next.js 16 (Turbopack, `proxy.ts`, ESLint CLI flat config), React 19.3, Zod 4, and replaced `xlsx` with `read-excel-file` / `write-excel-file` (`.xlsx` only, legacy `.xls` dropped) |
| **v0.10.1** | No | Removed cheburcheck TSPU block-check integration, API endpoint, and badges |
| **v0.11.0** | Yes — single-admin index, query indexes, active port-scan guard, draft `isSeeded` | Security and reliability hardening: lockout-safe UFW apply (`ufw insert`), strict IPv4/IPv6 SSRF validation, `POST /api/servers/config/export`, server routes by `Server.id` (with legacy `/servers/<host>` redirect), hardened AmneziaWG helper and non-blocking scan leases, accurate port-scan coverage, and faster rules-table rendering |
| **v0.11.1** | No | Fixed rules-table input losing focus after the first character while editing Group, Name, or address/port cells |

When upgrading from pre-v0.9.0, ensure migrate completes — legacy inventory data purged.

Pin image: `GHCR_IMAGE_TAG=v0.11.1` in `.env`.

## Rollback

1. Set `GHCR_IMAGE_TAG` to previous known-good tag
2. `docker compose ... pull && up -d`
3. If migration already applied forward-only, restoring older DB backup may be required — test rollback in staging

Database migrations are generally **not** reversed automatically.

## Zero-downtime

Single-container app — expect brief restart during `up -d`. Schedule maintenance window for production.

## Related docs

- [GHCR + Compose](../deployment/ghcr-compose.md)
- [Backup and restore](./backup-restore.md)
