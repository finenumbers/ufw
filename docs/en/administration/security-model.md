# Security model

UFW Remote Manager is a **privileged admin tool**: it stores SSH secrets, runs remote firewall commands, and exposes a web UI. Design assumptions and controls are documented here.

## Threat model (summary)

| Asset | Risk | Mitigation |
|-------|------|------------|
| SSH credentials | Disclosure | AES-256-GCM at rest; decrypted only for connections |
| Session cookie | Hijack | HTTPS, HTTP-only cookies, `BETTER_AUTH_SECRET` |
| Host impersonation | MITM on SSH | Host key fingerprint on first connect; unverified blocks apply |
| Unauthorized admin | Brute force | Single user; setup rate limit; strong passwords |
| CSRF / XSS | Account abuse | Framework defaults, CSP in production |
| Config export file | Secret leak | Password step-up; operator responsibility |

The app does **not** implement per-server ACLs — any logged-in admin can manage all servers.

## Authentication

- Better Auth email/password sessions
- Registration disabled after first user (`/setup` once)
- Logout clears session; login/logout audited

Run only over **HTTPS** in production (`APP_URL` must use https except localhost).

## Encryption at rest

| Secret | Key |
|--------|-----|
| Identity passwords and keys | `APP_ENCRYPTION_KEY` (32 bytes) |
| AmneziaWG private key | `APP_ENCRYPTION_KEY`; replaced or deleted only after the admin password is entered again |
| Session signing | `BETTER_AUTH_SECRET` (min 32 chars in prod) |

Rotating `APP_ENCRYPTION_KEY` without re-importing identities renders stored ciphertext unusable.

## Network exposure

Production compose (`docker-compose.prod.yml`):

- Postgres **not** published to host
- App listens inside Docker network for NPM
- Target SSH from app container to managed servers
- ICMP from the app container to pinned addresses of managed servers
- Optional AmneziaWG (`NET_ADMIN` and `/dev/net/tun`) inside the app container. The helper accepts only host routes (`/32`) and refuses the VPN endpoint, container subnets, and a default route. A compromised app process can still steer extra host routes into an already-up tunnel. Health does not depend on the tunnel
- HTTPS from the app container to cheburcheck.ru to check whether managed server hosts are restricted

TLS terminates at **Nginx Proxy Manager**. Internal HTTP between NPM and `finenumbers-ufw-app` is by design — see [Nginx Proxy Manager](../deployment/nginx-proxy-manager.md).

## SSH security

- Default block on private/metadata target IPs
- Optional `SSH_ALLOWED_CIDRS` for lab/VPN
- Optional `SSH_ALLOW_DOCKER_HOST` allows only the name `host.docker.internal`, which connects to the container's own gateway inside its subnet. It does not allow other private targets, and that name is not sent to block-check
- Host key TOFU — see [Servers and SSH](../concepts/servers-and-ssh.md)
- Apply blocked until host key verified

## Application hardening

Production HTTP headers (CSP, HSTS, etc.) via `next.config.ts`.

Health endpoint `/api/health` exposes version — no secrets.

## Audit

Sensitive actions write `auditEvent` rows: login, logout, apply, snapshot, port scan, config export, server changes. See [Audit log and export](./audit-log-and-export.md).

## Single replica

Rate limits and queues are **in-memory**. Multiple app replicas without shared state weaken rate limiting and queue guarantees.

## Reporting vulnerabilities

See [SECURITY.md](../../../SECURITY.md) in the repository root (English).

## Related docs

- [Environment variables](./environment-variables.md)
- [Architecture](../architecture.md)
