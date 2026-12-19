# Aggiornamento e rollback

## Aggiornamento (consigliato)

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env up -d
```

Il servizio **migrate** esegue `prisma migrate deploy` automaticamente.

Verificate:

```bash
./scripts/smoke-production.sh --env-file .env --ghcr --app-url "$APP_URL"
```

## Note versione

| Versione | Migrazione | Modifiche notevoli |
|---------|-----------|-----------------|
| **v0.9.0** | Sì — rimuove tabelle inventario legacy | UI inventario legacy rimossa |
| **v0.9.1** | No | Pulizia legacy, guardrail documentazione |
| **v0.9.2** | No | Fix sync apply, ciclo vita banner operazioni, scansione porte fuori coda SSH, guardia sovrapposizione |

Aggiornando da pre-v0.9.0, assicuratevi che migrate completi — dati inventario legacy eliminati.

Fissate immagine: `GHCR_IMAGE_TAG=v0.11.1` in `.env`.

v0.9.18: AmneziaWG facoltativo solo per i nodi selezionati. Ricreate il contenitore con `NET_ADMIN` e `/dev/net/tun`. La rotta predefinita resta diretta.

v0.9.19: il contrassegno di restrizione TSPU resta nella dashboard e non compare più nella barra laterale.

v0.9.21: dopo il riavvio, l'unica istanza riprende il tunnel AmneziaWG.

v0.9.22: la sincronizzazione UFW di un nodo AmneziaWG passa dal tunnel.

v0.9.23: un nodo AmneziaWG resta raggiungibile quando la sua route /32 è già installata.

v0.9.24: le righe dei server nella barra laterale usano gli stessi riempimenti blu e rosso delle schede della dashboard.

v0.9.25: la pagina AmneziaWG elenca i nodi nel tunnel e può togliere la loro rotta /32.

v0.9.26: il salvataggio di un nodo mostra il rifiuto dell'endpoint AmneziaWG, e quell'indirizzo è confrontato in modo numerico.

v0.9.27: lo stato UFW viene letto nella locale C e root avvia ufw senza sudo. Un firewall attivo non risulta più assente.

v0.9.28: i container Docker usano il prefisso `finenumbers-ufw-*` (con alias DNS `ufw-app` su `npm_proxy`), i download di `naabu` verificano lo SHA256 e le dipendenze hanno ricevuto aggiornamenti di sicurezza.

v0.10.0: aggiornamento a Next.js 16 (Turbopack, `proxy.ts`, ESLint CLI flat config), React 19.3 e Zod 4; `xlsx` è stato sostituito da `read-excel-file` / `write-excel-file` (solo `.xlsx`, rimosso il formato legacy `.xls`).

v0.10.1: rimossa completamente la verifica delle restrizioni TSPU tramite cheburcheck (servizio, endpoint API e badge).

v0.11.0: due migrazioni forward-only (indice single-admin, indici di query, guardia di scansione porte attiva e flag `isSeeded`); applicazione UFW sicura contro il blocco SSH (`ufw insert`), validazione SSRF IPv4/IPv6 rigorosa, `POST /api/servers/config/export`, routing server per `Server.id` (con reindirizzamento dei vecchi segnalibri `/servers/<host>`), helper AmneziaWG rafforzato con lease di scansione non bloccanti, copertura port scan più accurata e tabella regole più veloce.

v0.11.1: corretta la perdita di focus dopo il primo carattere durante la modifica di Gruppo, Nome, indirizzi o porte nella tabella delle regole.

## Rollback

1. Impostate `GHCR_IMAGE_TAG` al tag precedente noto buono
2. `docker compose ... pull && up -d`
3. Se la migrazione è già stata applicata forward-only, può essere necessario ripristinare backup DB più vecchio — testate rollback in staging

Le migrazioni database generalmente **non** vengono annullate automaticamente.

## Zero downtime

App a container singolo — aspettatevi breve restart durante `up -d`. Pianificate finestra manutenzione per produzione.

## Documenti correlati

- [GHCR + Compose](../deployment/ghcr-compose.md)
- [Backup e ripristino](./backup-restore.md)
