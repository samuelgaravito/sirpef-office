#!/usr/bin/env bash
set -euo pipefail

# SirpefOffice · despliegue con Docker Compose
#
# Uso:
#   ./scripts/deploy.sh
#
# Variables opcionales:
#   ENV_FILE=.env.production
#   COMPOSE_FILE=docker-compose.prod.yml
#   BACKUP_DIR=/var/backups/sirpefoffice
#   HEALTH_URL=http://127.0.0.1:8090/api/health
#   SKIP_GIT_PULL=1

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="${ENV_FILE:-.env.production}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
COMPOSE=(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE")
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
HEALTH_URL="${HEALTH_URL:-}"

log()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

[ -f "$ENV_FILE" ] || fail "No existe $ENV_FILE"
[ -f "$COMPOSE_FILE" ] || fail "No existe $COMPOSE_FILE"
command -v docker >/dev/null 2>&1 || fail "Docker no está instalado"
command -v curl >/dev/null 2>&1 || fail "curl no está instalado"

env_value() {
  local key="$1"
  awk -v key="$key" 'index($0, key "=") == 1 { sub("^" key "=", ""); print; exit }' "$ENV_FILE"
}

DATABASE_URL="$(env_value DATABASE_URL)"
WEB_PORT="$(env_value WEB_PORT)"
POSTGRES_USER="$(env_value POSTGRES_USER)"
POSTGRES_DB="$(env_value POSTGRES_DB)"
WEB_PORT="${WEB_PORT:-8080}"
POSTGRES_USER="${POSTGRES_USER:-sirpefoffice}"
POSTGRES_DB="${POSTGRES_DB:-sirpefoffice}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:${WEB_PORT}/api/health}"

[ -n "$DATABASE_URL" ] || fail "DATABASE_URL vacío en $ENV_FILE"

psql_cmd() {
  if [[ "$DATABASE_URL" == *"@db:"* ]]; then
    "${COMPOSE[@]}" exec -T db \
      psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -tA -c "$1"
  else
    docker run --rm --add-host=host.docker.internal:host-gateway \
      postgres:16-alpine \
      psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -tA -c "$1"
  fi
}

# La 0027 quedó fuera en algunas bases porque su fecha era anterior a la 0028.
# La aplicamos una sola vez si la tabla no existe y la base ya pasó de la 0028.
repair_0027() {
  local max_id table
  max_id="$(psql_cmd "select coalesce(max(id),0) from drizzle.__drizzle_migrations" 2>/dev/null || echo 0)"
  if [ "${max_id:-0}" -lt 28 ]; then
    return
  fi

  table="$(psql_cmd "select coalesce(to_regclass('public.push_subscriptions')::text,'')")"
  if [ "$table" = "push_subscriptions" ]; then
    return
  fi

  log "Reparando migración 0027 (push_subscriptions)"
  if [[ "$DATABASE_URL" == *"@db:"* ]]; then
    "${COMPOSE[@]}" exec -T db \
      psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 \
      < "$ROOT/backend/drizzle/0027_dapper_scourge.sql"
  else
    docker run --rm --add-host=host.docker.internal:host-gateway \
      -v "$ROOT/backend/drizzle/0027_dapper_scourge.sql:/tmp/0027.sql:ro" \
      postgres:16-alpine \
      psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f /tmp/0027.sql
  fi

  psql_cmd "insert into drizzle.__drizzle_migrations (hash, created_at)
    select '4e56579a97c18f72159f333382ea8ba08eb699c43337a18a433e8baa70346191', 1795615546852
    where not exists (
      select 1 from drizzle.__drizzle_migrations
      where hash = '4e56579a97c18f72159f333382ea8ba08eb699c43337a18a433e8baa70346191'
    )"
}

verify_schema() {
  local push_table session_cols migrations
  push_table="$(psql_cmd "select coalesce(to_regclass('public.push_subscriptions')::text,'')")"
  [ "$push_table" = "push_subscriptions" ] || \
    fail "Falta public.push_subscriptions (migración 0027)."

  session_cols="$(psql_cmd "select count(*) from information_schema.columns
    where table_schema='public' and table_name='refresh_tokens'
    and column_name in ('device_id','auth_at','session_id','last_activity_at','client_kind')")"
  [ "$session_cols" = "5" ] || \
    fail "Faltan columnas de sesión en refresh_tokens. Aplica las migraciones."

  migrations="$(psql_cmd "select count(*) || ' aplicadas, última ' || max(created_at)
    from drizzle.__drizzle_migrations")"
  echo "Migraciones: $migrations"
}

log "1/7 Código"
if [[ "${SKIP_GIT_PULL:-0}" != "1" ]]; then
  git pull --ff-only
fi
git log -1 --oneline

log "2/7 Construyendo imágenes"
"${COMPOSE[@]}" build --pull

log "3/7 Backup de la base"
mkdir -p "$BACKUP_DIR"
STAMP="$(date +%F-%H%M%S)"
BACKUP="$BACKUP_DIR/sirpefoffice-$STAMP.dump"
if [[ "$DATABASE_URL" == *"@db:"* ]]; then
  "${COMPOSE[@]}" exec -T db \
    pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB" > "$BACKUP"
else
  docker run --rm --add-host=host.docker.internal:host-gateway \
    postgres:16-alpine \
    pg_dump -Fc "$DATABASE_URL" > "$BACKUP"
fi
echo "Backup: $BACKUP"

log "4/7 Reparando migraciones antiguas saltadas"
repair_0027

log "5/7 Aplicando migraciones"
"${COMPOSE[@]}" --profile tools run --rm --build migrate

log "6/7 Verificando esquema"
verify_schema

log "7/7 Recreando contenedores y comprobando salud"
"${COMPOSE[@]}" up -d --force-recreate

for i in $(seq 1 30); do
  if curl -fsS "$HEALTH_URL" 2>/dev/null | grep -q '"ok":true'; then
    echo "API OK: $HEALTH_URL"
    break
  fi
  if [ "$i" -eq 30 ]; then
    fail "La API no respondió en $HEALTH_URL"
  fi
  sleep 2
done

"${COMPOSE[@]}" ps
"${COMPOSE[@]}" logs --tail=80 api
