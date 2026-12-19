# Atualização e rollback

## Atualização (recomendado)

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env up -d
```

O serviço **migrate** executa `prisma migrate deploy` automaticamente.

Verifique:

```bash
./scripts/smoke-production.sh --env-file .env --ghcr --app-url "$APP_URL"
```

## Notas de versão

| Versão | Migration | Alterações notáveis |
|--------|-----------|---------------------|
| **v0.9.0** | Sim — remove tabelas de inventário legacy | UI de inventário legacy removida |
| **v0.9.1** | Não | Limpeza legacy, guardrails de docs |
| **v0.9.2** | Não | Correção sync apply, ciclo de vida do banner de operações, varredura de portas fora da fila SSH, guarda de sobreposição |

Ao atualizar de pré-v0.9.0, garanta que migrate complete — dados de inventário legacy purgados.

Fixe imagem: `GHCR_IMAGE_TAG=v0.11.1` no `.env`.

v0.9.18: AmneziaWG opcional só para nós marcados. Recrie o contêiner com `NET_ADMIN` e `/dev/net/tun`. A rota padrão continua direta.

v0.9.19: a marca de restrição TSPU permanece no painel e não aparece mais na barra lateral.

v0.9.21: após reiniciar, a única instância assume o túnel AmneziaWG.

v0.9.22: a sincronização UFW de um nó AmneziaWG usa o túnel.

v0.9.23: um nó AmneziaWG continua acessível quando a rota /32 já está instalada.

v0.9.24: as linhas de servidores na barra lateral usam os mesmos fundos azul e vermelho dos cartões do painel.

v0.9.25: a página AmneziaWG lista os nós no túnel e pode remover a rota /32 deles.

v0.9.26: ao salvar um nó, a recusa do endpoint AmneziaWG aparece, e esse endereço é comparado numericamente.

v0.9.27: o status do UFW é lido na locale C, e root executa o ufw sem sudo. Um firewall ativo não é mais informado como ausente.

v0.9.28: os contêineres Docker usam o prefixo `finenumbers-ufw-*` (com alias DNS `ufw-app` na rede `npm_proxy`), os downloads do `naabu` verificam SHA256 e as dependências receberam atualizações de segurança.

v0.10.0: atualização para Next.js 16 (Turbopack, `proxy.ts`, ESLint CLI flat config), React 19.3 e Zod 4; `xlsx` foi substituído por `read-excel-file` / `write-excel-file` (apenas `.xlsx`, formato legado `.xls` removido).

v0.10.1: removida completamente a verificação de restrições TSPU via cheburcheck (serviço, endpoint da API e selos).

v0.11.0: duas migrations forward-only (índice single-admin, índices de consulta, guarda de varredura de portas ativa e flag `isSeeded`); aplicação UFW protegida contra bloqueio SSH (`ufw insert`), validação SSRF estrita de IPv4/IPv6, `POST /api/servers/config/export`, rotas de servidor por `Server.id` (com redirecionamento dos favoritos antigos `/servers/<host>`), helper AmneziaWG endurecido com leases de varredura não bloqueantes, cobertura de varredura mais precisa e tabela de regras mais rápida.

v0.11.1: corrigida a perda de foco após o primeiro caractere ao editar Grupo, Nome, endereços ou portas na tabela de regras.

## Rollback

1. Defina `GHCR_IMAGE_TAG` para tag anterior conhecida como boa
2. `docker compose ... pull && up -d`
3. Se migration já aplicada forward-only, restore de backup DB mais antigo pode ser necessário — teste rollback em staging

Migrations de banco geralmente **não** são revertidas automaticamente.

## Zero-downtime

App de container único — espere breve restart durante `up -d`. Agende janela de manutenção para produção.

## Documentos relacionados

- [GHCR + Compose](../deployment/ghcr-compose.md)
- [Backup e restauração](./backup-restore.md)
