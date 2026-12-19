#!/bin/sh
set -e

if [ "$NODE_ENV" = "production" ]; then
  if [ -z "$BETTER_AUTH_SECRET" ]; then
    echo "BETTER_AUTH_SECRET is required in production" >&2
    exit 1
  fi
  if [ -z "$APP_ENCRYPTION_KEY" ]; then
    echo "APP_ENCRYPTION_KEY is required in production" >&2
    exit 1
  fi
  if [ -z "$APP_URL" ] && [ -z "$BETTER_AUTH_URL" ]; then
    echo "APP_URL is required in production" >&2
    exit 1
  fi
fi

if [ -x /usr/local/bin/amneziawg-go ]; then
  mkdir -p /run/awg /var/run/amneziawg
  chown root:nodejs /run/awg
  chmod 0750 /run/awg

  AWG_SOCKET_GID="$(id -g nextjs)"
  AWG_DB_IPS="$(node -e '
    const dns = require("node:dns").promises;
    (async () => {
      try {
        const raw = process.env.DATABASE_URL || "";
        if (!raw) return;
        const host = new URL(raw).hostname.replace(/^\[|\]$/g, "");
        if (!host) return;
        const list = await dns.lookup(host, { family: 4, all: true });
        process.stdout.write([...new Set(list.map((r) => r.address))].join(","));
      } catch {}
    })();
  ')"

  (
    while true; do
      env -i \
        PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
        AWG_SOCKET_GID="$AWG_SOCKET_GID" \
        AWG_DB_IPS="$AWG_DB_IPS" \
        node /usr/local/lib/awg-helper.mjs || true
      sleep 1
    done
  ) &

  i=0
  while [ ! -S /run/awg/helper.sock ] && [ "$i" -lt 50 ]; do
    i=$((i + 1))
    sleep 0.1
  done
fi

exec setpriv --reuid=nextjs --regid=nodejs --init-groups --inh-caps=-all node server.js
