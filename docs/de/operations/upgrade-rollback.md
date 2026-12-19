# Upgrade und Rollback

## Upgrade (empfohlen)

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env up -d
```

Der **migrate**-Service führt `prisma migrate deploy` automatisch aus.

Verifizieren:

```bash
./scripts/smoke-production.sh --env-file .env --ghcr --app-url "$APP_URL"
```

## Versionshinweise

| Version | Migration | Wichtige Änderungen |
|---------|-----------|---------------------|
| **v0.9.0** | Ja — entfernt Legacy-Inventar-Tabellen | Legacy-Inventar-UI entfernt |
| **v0.9.1** | Nein | Legacy-Bereinigung, Doc-Guardrails |
| **v0.9.2** | Nein | Apply-Sync-Fix, Vorgangsbanner-Lebenszyklus, Portscan außerhalb SSH-Warteschlange, Overlap-Schutz |

Beim Upgrade von vor v0.9.0 sicherstellen, dass Migrate abgeschlossen ist — Legacy-Inventar-Daten bereinigt.

Image pinnen: `GHCR_IMAGE_TAG=v0.11.1` in `.env`.

v0.9.18: optionales AmneziaWG nur für markierte Knoten. Container mit `NET_ADMIN` und `/dev/net/tun` neu erstellen. Die Standardroute bleibt direkt.

v0.9.19: Die TSPU-Markierung bleibt im Dashboard und erscheint nicht mehr in der Seitenleiste.

v0.9.21: Nach einem Neustart übernimmt die einzige App-Instanz den AmneziaWG-Tunnel.

v0.9.22: UFW-Sync eines AmneziaWG-Knotens läuft durch den Tunnel.

v0.9.23: Ein AmneziaWG-Knoten bleibt erreichbar, wenn seine /32-Route schon steht.

v0.9.24: Serverzeilen in der Seitenleiste nutzen dieselben blauen und roten Flächen wie die Dashboard-Karten.

v0.9.25: Die AmneziaWG-Seite zeigt die Knoten im Tunnel und kann ihre /32-Route entfernen.

v0.9.26: Beim Speichern eines Knotens erscheint die Ablehnung des AmneziaWG-Endpoints, und diese Adresse wird numerisch verglichen.

v0.9.27: Der UFW-Status wird in der Locale C gelesen, und root startet ufw ohne sudo. Ein aktiver Firewall wird nicht als fehlend gemeldet.

v0.9.28: Docker-Container verwenden das Präfix `finenumbers-ufw-*` (mit `ufw-app`-DNS-Alias in `npm_proxy`), `naabu`-Downloads prüfen SHA256, und Abhängigkeiten erhielten Sicherheitsupdates.

v0.10.0: Upgrade auf Next.js 16 (Turbopack, `proxy.ts`, ESLint CLI Flat Config), React 19.3 und Zod 4; `xlsx` wurde durch `read-excel-file` / `write-excel-file` ersetzt (nur `.xlsx`, Legacy-`.xls` entfernt).

v0.10.1: Die cheburcheck-TSPU-Sperrprüfung (Service, API-Endpunkt und Badges) wurde vollständig entfernt.

v0.11.0: zwei Forward-only-Migrationen (Single-Admin-Index, Abfrageindizes, aktiver Portscan-Guard, Draft-Flag `isSeeded`); Lockout-sicheres UFW-Apply (`ufw insert`), strenge IPv4/IPv6-SSRF-Prüfung, `POST /api/servers/config/export`, Server-Routen über `Server.id` (mit Weiterleitung alter `/servers/<host>`-Lesezeichen), gehärteter AmneziaWG-Helper samt nicht-blockierenden Scan-Leases sowie genauere Portscan-Auswertung und schnellere Regeltabelle.

v0.11.1: Fokusverlust in Eingabefeldern der Regeltabelle (Gruppe, Name, Adressen/Ports) nach dem ersten Zeichen behoben.

## Rollback

1. `GHCR_IMAGE_TAG` auf vorherigen bekannt guten Tag setzen
2. `docker compose ... pull && up -d`
3. Wenn Migration bereits forward-only angewendet, kann Wiederherstellung älterer DB-Backups nötig sein — Rollback in Staging testen

Datenbankmigrationen werden im Allgemeinen **nicht** automatisch rückgängig gemacht.

## Zero-Downtime

Single-Container-App — kurzer Neustart während `up -d` erwarten. Wartungsfenster in Produktion planen.

## Verwandte Dokumentation

- [GHCR + Compose](../deployment/ghcr-compose.md)
- [Backup und Wiederherstellung](./backup-restore.md)
