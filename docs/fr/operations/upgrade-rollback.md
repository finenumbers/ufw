# Mise à niveau et retour arrière

## Mise à niveau (recommandée)

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env up -d
```

Le service **migrate** exécute `prisma migrate deploy` automatiquement.

Vérifier :

```bash
./scripts/smoke-production.sh --env-file .env --ghcr --app-url "$APP_URL"
```

## Notes de version

| Version | Migration | Changements notables |
|---------|-----------|---------------------|
| **v0.9.0** | Oui — supprime les tables d'inventaire legacy | Interface inventaire legacy supprimée |
| **v0.9.1** | Non | Nettoyage legacy, garde-fous documentation |
| **v0.9.2** | Non | Correction sync application, cycle de vie bannière opérations, scan de ports hors file SSH, garde chevauchement |

Lors de la mise à niveau depuis pré-v0.9.0, s'assurer que migrate se termine — données inventaire legacy purgées.

Épingler l'image : `GHCR_IMAGE_TAG=v0.11.1` dans `.env`.

v0.9.18 : AmneziaWG facultatif, uniquement pour les nœuds cochés. Recréez le conteneur avec `NET_ADMIN` et `/dev/net/tun`. La route par défaut reste directe.

v0.9.19 : l'indicateur de restriction TSPU reste sur le tableau de bord et n'apparaît plus dans la barre latérale.

v0.9.21 : après redémarrage, la seule instance reprend le tunnel AmneziaWG.

v0.9.22 : la synchro UFW d'un nœud AmneziaWG passe par le tunnel.

v0.9.23 : un nœud AmneziaWG reste joignable quand sa route /32 est déjà installée.

v0.9.24 : les lignes de serveurs dans le panneau utilisent les mêmes fonds bleu et rouge que les cartes du tableau de bord.

v0.9.25 : la page AmneziaWG liste les nœuds du tunnel et peut retirer leur route /32.

v0.9.26 : l'enregistrement d'un nœud affiche le refus de l'endpoint AmneziaWG, et cette adresse est comparée numériquement.

v0.9.27 : l'état UFW est lu en locale C, et root lance ufw sans sudo. Un pare-feu actif n'est plus signalé comme absent.

v0.9.28 : les conteneurs Docker utilisent le préfixe `finenumbers-ufw-*` (avec alias DNS `ufw-app` sur `npm_proxy`), les téléchargements de `naabu` vérifient le SHA256 et les dépendances ont reçu des correctifs de sécurité.

v0.10.0 : mise à niveau vers Next.js 16 (Turbopack, `proxy.ts`, ESLint CLI flat config), React 19.3 et Zod 4 ; `xlsx` est remplacé par `read-excel-file` / `write-excel-file` (`.xlsx` uniquement, l'ancien `.xls` est retiré).

v0.10.1 : suppression complète de la vérification des restrictions TSPU via cheburcheck (service, point de terminaison API et badges).

v0.11.0 : deux migrations forward-only (index single-admin, index de requêtes, garde de scan de ports actif, indicateur `isSeeded`) ; application UFW sans coupure SSH (`ufw insert`), validation SSRF IPv4/IPv6 stricte, `POST /api/servers/config/export`, routage serveur par `Server.id` (avec redirection des anciens favoris `/servers/<host>`), helper AmneziaWG durci avec baux de scan non bloquants, couverture port scan plus précise et tableau des règles plus rapide.

v0.11.1 : correction de la perte de focus dans les champs du tableau des règles (Groupe, Nom, adresses et ports) après le premier caractère.

## Retour arrière

1. Définir `GHCR_IMAGE_TAG` sur le tag précédent connu bon
2. `docker compose ... pull && up -d`
3. Si migration déjà appliquée forward-only, restauration d'une sauvegarde BD plus ancienne peut être requise — tester le retour arrière en staging

Les migrations base de données ne sont généralement **pas** inversées automatiquement.

## Zéro interruption

Application mono-conteneur — attendre un bref redémarrage pendant `up -d`. Planifier une fenêtre de maintenance pour la production.

## Documentation associée

- [GHCR + Compose](../deployment/ghcr-compose.md)
- [Sauvegarde et restauration](./backup-restore.md)
