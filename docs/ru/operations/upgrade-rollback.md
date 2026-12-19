# Обновление и откат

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
| **v0.9.3** | No | Гибкая ширина колонки Name |
| **v0.9.4** | No | Фиолетовая подсветка пересекающихся адресов |
| **v0.9.5** | No | Enable UFW, i18n таблицы, host key guard на apply, CI gate release |
| **v0.9.6** | No | Grace polling баннера операций, fix залипания sync, terminal banner TTL |
| **v0.9.7** | No | ICMP-доступность: бейдж задержки на карточках и красная подсветка недоступных узлов |
| **v0.9.8** | No | ICMP-бейдж для частных и CGNAT-адресов; явная метка, если ping в контейнере не запускается |
| **v0.9.9** | No | Отдельный ICMP-результат каждого адреса: задержка или «Недоступен», красная карточка и строка |
| **v0.9.10** | No | Обычный ping сохранённого хоста; отсутствие ping больше не помечает все узлы недоступными |
| **v0.9.11** | No | ping остаётся в образе: удаление libcap2-bin снимало пакет iputils-ping |
| **v0.9.12** | No | Проба ping не ждёт обратный DNS, поэтому мёртвый PTR больше не помечает живой узел недоступным |
| **v0.9.13** | No | Бейдж ограничения ТСПУ через cheburcheck под бейджем ping |
| **v0.9.14** | No | Проверка ТСПУ раз в 10 минут; на карточках серверов только хост |
| **v0.9.15** | No | Светло-синяя карточка при блокировке ТСПУ; светло-красная при отсутствии ping |
| **v0.9.16** | No | Opt-in SSH на компьютер с контейнером через `host.docker.internal` |
| **v0.9.17** | No | SSH к своему хосту идёт на шлюз сети контейнера, не на docker0 |
| **v0.9.18** | Yes — конфигурация AmneziaWG | Необязательный туннель AmneziaWG только для узлов, где это включено. Пересоздайте контейнер app с `NET_ADMIN` и `/dev/net/tun`. Маршрут по умолчанию остаётся прямым |
| **v0.9.19** | No | Метка ограничения ТСПУ остаётся на dashboard и больше не показывается в боковой панели |
| **v0.9.21** | No | После перезапуска единственный экземпляр сам забирает туннель AmneziaWG, а не сообщает, что его держит другой |
| **v0.9.22** | No | Синхронизация UFW узла с AmneziaWG идёт через туннель. Ошибка соединения показывается в операции |
| **v0.9.23** | No | Узел AmneziaWG открывается повторно, когда его маршрут /32 уже стоит на туннеле |
| **v0.9.24** | No | Строки узлов в боковой панели закрашиваются так же, как карточки на dashboard: синим и красным |
| **v0.9.25** | No | Страница AmneziaWG показывает узлы, которые идут через туннель, и может снять их /32 |
| **v0.9.26** | No | Сохранение узла показывает отказ из-за endpoint AmneziaWG, а сам адрес сравнивается численно |
| **v0.9.27** | No | Статус UFW читается в локали C, а root запускает ufw без sudo, поэтому активный фаервол не показывается как отсутствующий |
| **v0.9.28** | No | Docker-контейнеры переименованы в `finenumbers-ufw-*` (с DNS-алиасом `ufw-app` в `npm_proxy`), для `naabu` добавлена проверка SHA256, обновлены зависимости с закрытием уязвимостей |
| **v0.10.0** | No | Обновление до Next.js 16 (Turbopack, `proxy.ts`, ESLint CLI flat config), React 19.3 и Zod 4; `xlsx` заменён на `read-excel-file` / `write-excel-file` (только `.xlsx`, устаревший `.xls` убран) |
| **v0.10.1** | No | Удалена проверка ограничений ТСПУ через cheburcheck (сервис, API и бейджи) |
| **v0.11.0** | Yes — индекс single-admin, индексы запросов, ограничение активного port scan и `DraftSession.isSeeded` | Комплексное укрепление безопасности и надёжности: безопасное применение UFW без SSH-lockout (`ufw insert`), строгая IPv4/IPv6 SSRF-валидация, `POST /api/servers/config/export`, маршрутизация `/servers/[serverId]` (с редиректом старых `/servers/<host>`), укрепление AmneziaWG helper и неблокирующих scan leases, точный анализ покрытия port scan и ускорение таблицы правил |
| **v0.11.1** | No | Исправлена потеря фокуса в полях таблицы правил (Группа, Имя, адреса и порты) после ввода первого символа |

When upgrading from pre-v0.9.0, ensure migrate completes — legacy inventory data purged.

Pin image: `GHCR_IMAGE_TAG=v0.11.1` in `.env`.

## Rollback

1. Set `GHCR_IMAGE_TAG` to previous known-good tag
2. `docker compose ... pull && up -d`
3. If migration already applied forward-only, restoring older DB backup may be required — test rollback in staging

Database migrations are generally **not** reversed automatically.

## Zero-downtime

Single-container app — expect brief restart during `up -d`. Schedule maintenance window for production.

## Связанные документы

- [GHCR + Compose](../deployment/ghcr-compose.md)
- [Резервное копирование и восстановление](./backup-restore.md)
