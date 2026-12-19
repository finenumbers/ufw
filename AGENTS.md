# UFW Remote Manager — Project Rules (AGENTS.md)

Self-hosted web service for managing **UFW** firewalls on remote Linux servers over **SSH**.
Stack: Next.js 15 (App Router, standalone output), React 19, TypeScript (`strict`), PostgreSQL 16 + Prisma 6, Better Auth, `next-intl` (7 locales), Tailwind CSS 4, `ssh2`, `p-queue`, Docker / GHCR / Portainer.

## Architecture & Critical Invariants

- **Single-admin, single-replica**: One admin account (created via `/setup`), in-memory rate limits and queues (`p-queue`). Do not assume multi-replica shared state without introducing external storage.
- **Cache-first server detail**: Never open SSH on initial SSR page load (`src/app/(app)/servers/[serverAddress]/page.tsx`). Live SSH runs only on explicit user actions (Refresh Status, Initial Sync, Install/Enable UFW, Apply confirm).
- **Per-server SSH queue**: Serialize SSH operations AND their post-SSH DB writes (snapshot persist, `RuleRecord` sync, draft origin-state updates) inside the same per-server `p-queue` hold (concurrency `1`).
- **Port scan stays outside SSH queue**: External Naabu/Nmap scans run locally in the app container and must never block UFW SSH operations; overlap is prevented separately (one `PENDING`/`RUNNING` scan per server).
- **UFW safety**:
  - Read remote UFW status in the `C` locale (`LC_ALL=C`) and run without `sudo` when connected as `root`.
  - Never treat a failed remote UFW read as an empty ruleset.
  - Require verified SSH host key (`sshHostKeyVerified`) and explicit user confirmation before applying UFW changes.
- **AmneziaWG (`awg0`)**:
  - Opt-in per server (`Server.useAwg`); never becomes the container's default route.
  - Privileged operations (`amneziawg-go`, `awg`, `ip route`, `iptables`) live in `docker/awg-helper.mjs` over `/run/awg/helper.sock`; the Next.js server runs unprivileged as `nextjs` (`docker/entrypoint.sh`).
  - Only `/32` host routes are allowed; refuse container subnets, loopback/reserved ranges, and the AmneziaWG endpoint IP. Postgres, the admin panel, and `cheburcheck.ru` stay on the normal container route.

## Security Boundaries

- Never commit `.env`, `.env.production`, backups, SSH keys, or credential exports.
- Encrypt SSH credentials and AmneziaWG private keys at rest with AES-256-GCM (`APP_ENCRYPTION_KEY`, 32 decoded bytes).
- Keep all `/api/*` routes authenticated via session check in `src/middleware.ts` and route handlers, except `/api/auth/*` and `/api/health`.
- Preserve SSH target validation (`SSH_ALLOWED_CIDRS`, `SSH_ALLOW_DOCKER_HOST`) — private/metadata IPs stay blocked by default, and `host.docker.internal` is opt-in only and excluded from block-check.
- Production `APP_URL` must use HTTPS (except `localhost` / `127.0.0.1`); security headers (CSP, HSTS, etc.) are configured in `next.config.ts`.

## Localization & Documentation (7 Locales)

Supported locales: `en`, `de`, `fr`, `es`, `it`, `pt-BR`, `ru`.

- **UI strings (`src/i18n/messages/*.json`)**: Every key added, renamed, or removed in `en.json` must be mirrored across all 7 locale JSON files with zero orphan keys. Verify with `npm run i18n:check`.
- **Docs (`docs/<locale>/`)**: Keep 1:1 file parity across all 7 locales (currently 29 files each), valid relative Markdown links, and zero banned legacy `docker-monitor` / `DOCKER_INVENTORY` phrases (see `scripts/docs-check.ts`). Verify with `npm run docs:check`.

## Verification Commands

Target runtime in CI and Docker is **Node 22** (`Dockerfile`, `.github/workflows/ci.yml`).
Run before committing or tagging a release:

```bash
npx prisma generate
npm test
npm run i18n:check
npm run docs:check
npm run deadcode:check
npm run lint
npm run build
```

- Always run `npm run deadcode:check` (`knip`) and `npx tsc --noEmit` before tagging so unused exports or test type drift never slip into releases.
- When changing `prisma/schema.prisma`, create a forward-only Prisma migration under `prisma/migrations/`.
- When changing `Dockerfile`, `docker-compose*.yml`, or `deploy/portainer.stack.yml`:
  - Target `linux/amd64` only (`arm64` images are not needed).
  - All Docker `container_name` values must start with `finenumbers-` (`finenumbers-ufw-app`, `finenumbers-ufw-postgres`, `finenumbers-ufw-migrate`), matching the other Finenumbers stacks. Keep the `ufw-app` DNS alias on `npm_proxy` for backward compatibility with existing Nginx Proxy Manager setups.
  - Validate compose config and keep `NET_RAW`, `NET_ADMIN`, `/dev/net/tun`, and `iputils-ping` intact.

## Release Checklist

1. Bump version in `package.json` and `package-lock.json`.
2. Update version references in `README.md`, `docs/README.md`, and across all 7 locales in:
   - `docs/<locale>/README.md`
   - `docs/<locale>/architecture.md`
   - `docs/<locale>/introduction.md`
   - `docs/<locale>/operations/upgrade-rollback.md`
3. Run the full verification suite (`test`, `i18n:check`, `docs:check`, `deadcode:check`, `lint`, `build`) before pushing tag `v*.*.*`.
