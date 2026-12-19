# Actualización y reversión

## Actualización (recomendada)

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.ghcr.yml --env-file .env up -d
```

El servicio **migrate** ejecuta `prisma migrate deploy` automáticamente.

Verifique:

```bash
./scripts/smoke-production.sh --env-file .env --ghcr --app-url "$APP_URL"
```

## Notas de versión

| Versión | Migración | Cambios notables |
|---------|-----------|------------------|
| **v0.9.0** | Sí — elimina tablas de inventario legacy | Interfaz de inventario legacy eliminada |
| **v0.9.1** | No | Limpieza legacy, guardrails de documentación |
| **v0.9.2** | No | Corrección sync aplicación, ciclo de vida banner operaciones, escaneo puertos fuera cola SSH, protección solapamiento |

Al actualizar desde pre-v0.9.0, asegure que migrate complete — datos de inventario legacy purgados.

Fije imagen: `GHCR_IMAGE_TAG=v0.11.1` en `.env`.

v0.9.18: AmneziaWG opcional solo para nodos marcados. Recree el contenedor con `NET_ADMIN` y `/dev/net/tun`. La ruta predeterminada sigue directa.

v0.9.19: La marca de restricción TSPU permanece en el panel y ya no aparece en la barra lateral.

v0.9.21: Tras reiniciar, la única instancia toma el túnel AmneziaWG.

v0.9.22: La sincronización UFW de un nodo AmneziaWG usa el túnel.

v0.9.23: Un nodo AmneziaWG sigue accesible cuando su ruta /32 ya está instalada.

v0.9.24: Las filas de servidores en el panel usan el mismo relleno azul y rojo que las tarjetas del panel.

v0.9.25: La página AmneziaWG lista los nodos del túnel y puede quitar su ruta /32.

v0.9.26: Al guardar un nodo se muestra el rechazo del endpoint de AmneziaWG, y esa dirección se compara de forma numérica.

v0.9.27: el estado de UFW se lee en la locale C, y root ejecuta ufw sin sudo. Un cortafuegos activo no se informa como ausente.

v0.9.28: los contenedores Docker usan el prefijo `finenumbers-ufw-*` (con alias DNS `ufw-app` en `npm_proxy`), las descargas de `naabu` verifican SHA256 y las dependencias recibieron actualizaciones de seguridad.

v0.10.0: actualización a Next.js 16 (Turbopack, `proxy.ts`, configuración plana de ESLint CLI), React 19.3 y Zod 4; `xlsx` se reemplazó por `read-excel-file` / `write-excel-file` (solo `.xlsx`, se eliminó el formato legado `.xls`).

v0.10.1: se eliminó por completo la comprobación de restricciones TSPU mediante cheburcheck (servicio, endpoint de API e insignias).

v0.11.0: dos migraciones forward-only (índice single-admin, índices de consulta, guarda de escaneo de puertos activo y marca `isSeeded`); aplicación UFW segura frente a bloqueo SSH (`ufw insert`), validación SSRF estricta para IPv4/IPv6, `POST /api/servers/config/export`, rutas de servidor por `Server.id` (con redirección de marcadores `/servers/<host>`), helper de AmneziaWG reforzado con leases de escaneo no bloqueantes, cobertura de escaneo más precisa y tabla de reglas más rápida.

v0.11.1: corregida la pérdida de foco tras el primer carácter al editar Grupo, Nombre, direcciones o puertos en la tabla de reglas.

## Reversión

1. Configure `GHCR_IMAGE_TAG` a etiqueta anterior conocida como buena
2. `docker compose ... pull && up -d`
3. Si la migración ya avanzó solo hacia adelante, puede requerirse restaurar copia de BD anterior — pruebe reversión en staging

Las migraciones de base de datos generalmente **no** se revierten automáticamente.

## Cero tiempo de inactividad

App de contenedor único — espere reinicio breve durante `up -d`. Programe ventana de mantenimiento para producción.

## Documentos relacionados

- [GHCR + Compose](../deployment/ghcr-compose.md)
- [Copia de seguridad y restauración](./backup-restore.md)
