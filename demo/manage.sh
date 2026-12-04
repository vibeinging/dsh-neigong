#!/usr/bin/env bash
# 公开体验站全栈运维脚本（纯 docker 命令，零 docker compose 依赖）
# 管理 5 个完全隔离的容器（全部对接真实官方开源老系统，无自写 mock 网页）：
#   - neigong-demo-postgres (PostgreSQL)
#   - neigong-demo-redmine  (官方原版 Redmine 6，SQLite，挂在 /demo-redmine/)
#   - neigong-demo-gitea    (官方原版 Gitea 1.22，SQLite，挂在 /demo-gitea/)
#   - neigong-demo-llm      (纯内网零成本演示 LLM，仅供 ⌘J 管理助手，不对外暴露)
#   - neigong-demo-server   (内功台单容器，公开体验站防打架安全锁开启)
#
# 用法：
#   ./manage.sh start    # 启动整套栈（不清空现有数据）
#   ./manage.sh stop     # 停止体验站全部容器
#   ./manage.sh seed     # 仅重新执行老系统接入与工作台初始化
#   ./manage.sh reset    # 定时重置：清空数据并重新初始化两套开源老系统与工作台
#   ./manage.sh status   # 查看容器状态与健康检查

set -euo pipefail

BASE="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="${DEMO_ENV_FILE:-$BASE/demo.env}"
if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

NET="${DEMO_NET:-dsh-neigong-demo-net}"
NEIGONG_IMAGE="${NEIGONG_IMAGE:-${DSH_NEIGONG_IMAGE:-ghcr.io/vibeinging/dsh-neigong:v0.1.1}}"
LLM_IMAGE="${LLM_IMAGE:-dsh-neigong-demo-llm:v0.1.1}"
REDMINE_IMAGE="${REDMINE_IMAGE:-redmine:6-alpine}"
GITEA_IMAGE="${GITEA_IMAGE:-gitea/gitea:1.22-rootless}"
PG_IMAGE="${PG_IMAGE:-postgres:17-alpine}"
NODE_IMAGE="${NODE_IMAGE:-node:22-bookworm-slim}"

PG_NAME="neigong-demo-postgres"
LLM_NAME="neigong-demo-llm"
REDMINE_NAME="neigong-demo-redmine"
GITEA_NAME="neigong-demo-gitea"
SRV_NAME="neigong-demo-server"
SEED_SRV_NAME="neigong-demo-seeder-srv"

PG_USER="${POSTGRES_USER:-dsh_neigong}"
PG_DB="${POSTGRES_DB:-dsh_neigong_demo}"
DEMO_PG_PASS="${DEMO_PG_PASS:-${POSTGRES_PASSWORD:?请在 demo.env 中设置 POSTGRES_PASSWORD}}"
DEMO_SECRET_KEY="${DSH_NEIGONG_SECRET_KEY:?请在 demo.env 中设置 DSH_NEIGONG_SECRET_KEY（32 字节 base64）}"
DEMO_ADMIN_USER="${DEMO_ADMIN_USER:-${DSH_NEIGONG_BOOTSTRAP_ADMIN:-admin}}"
DEMO_ADMIN_PASS="${DEMO_ADMIN_PASS:-${DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD:?请在 demo.env 中设置 DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD}}"
DEMO_PUBLIC_URL="${DEMO_PUBLIC_URL:-${DSH_NEIGONG_PUBLIC_URL:-https://neigong.mediaprogram.cn}}"
DEMO_COOKIE_SECURE="${DEMO_COOKIE_SECURE:-${DSH_NEIGONG_COOKIE_SECURE:-true}}"
DEMO_RESET_LABEL="${DEMO_RESET_LABEL:-${DSH_NEIGONG_DEMO_RESET:-每 2 小时}}"
DEMO_RESET_EVERY="${DEMO_RESET_EVERY:-${DSH_NEIGONG_DEMO_RESET_EVERY:-2h}}"

REDMINE_SECRET_KEY_BASE="${REDMINE_SECRET_KEY_BASE:-xinghe-redmine6-demo-secret-key-base-2026-0123456789abcdef}"
REDMINE_PREFIX="${REDMINE_PREFIX:-/demo-redmine}"
GITEA_SECRET_KEY="${GITEA_SECRET_KEY:-neigong-demo-gitea-secret-key-2026}"
GITEA_OWNER="${GITEA_OWNER:-xinghe-dev}"
GITEA_ADMIN_PASS="${GITEA_ADMIN_PASS:-XingheGiteaDemo2026!}"
GITEA_ROOT_URL="${GITEA_ROOT_URL:-${DEMO_PUBLIC_URL%/}/demo-gitea/}"

PORT_NEIGONG="${PORT_NEIGONG:-8091}"
PORT_GITEA="${PORT_GITEA:-8093}"
PORT_REDMINE="${PORT_REDMINE:-8094}"
PORT_SEED="${PORT_SEED:-18091}"

DATA_DIR="${DEMO_DATA_DIR:-$BASE/data}"
STATS_DIR="${DEMO_STATS_DIR:-$BASE/stats}"
LOCK_FILE="${DEMO_LOCK_FILE:-$BASE/.manage.lock}"

DEFAULT_DEMO_SYSTEMS='[{"name":"Redmine 6（官方原版项目管理与工单）","tag":"L3 员工身份保权","url":"/demo-redmine/","desc":"零改源码运行官方 Redmine 6（含项目/工单/甘特图/日历/Wiki），支持切不同员工实时验真私有财务项目隔离"},{"name":"Gitea 1.22（官方原版研发代码与工单）","tag":"托管 PAT + 写确认","url":"/demo-gitea/","desc":"零改源码运行官方 Gitea 1.22 仓库与 Issue 系统，由内功台托管密钥并对写操作强制人工确认"}]'
DEMO_SYSTEMS_JSON="${DSH_NEIGONG_DEMO_SYSTEMS:-$DEFAULT_DEMO_SYSTEMS}"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"
}

ensure_dirs_and_net() {
  mkdir -p "$DATA_DIR/pg" "$DATA_DIR/neigong" "$DATA_DIR/gitea-data" "$DATA_DIR/gitea-config" "$DATA_DIR/redmine-sqlite" "$DATA_DIR/redmine-files" "$STATS_DIR"
  chown -R 10001:10001 "$DATA_DIR/neigong" "$STATS_DIR" 2>/dev/null || true
  chown -R 1000:1000 "$DATA_DIR/gitea-data" "$DATA_DIR/gitea-config" 2>/dev/null || true
  chown -R 999:999 "$DATA_DIR/redmine-sqlite" "$DATA_DIR/redmine-files" 2>/dev/null || true
  chmod 0777 "$DATA_DIR/redmine-sqlite" "$DATA_DIR/redmine-files" 2>/dev/null || true
  docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
}

wait_http() {
  local url="$1" name="$2" tries="${3:-60}"
  for _ in $(seq 1 "$tries"); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  log "ERROR: $name 未在 ${tries}s 内就绪 ($url)"
  return 1
}

start_pg() {
  docker rm -f "$PG_NAME" >/dev/null 2>&1 || true
  docker run -d --name "$PG_NAME" \
    --network "$NET" \
    --restart unless-stopped \
    --memory 256m \
    -e "POSTGRES_DB=$PG_DB" \
    -e "POSTGRES_USER=$PG_USER" \
    -e "POSTGRES_PASSWORD=$DEMO_PG_PASS" \
    -v "$DATA_DIR/pg:/var/lib/postgresql/data" \
    "$PG_IMAGE" >/dev/null
  for _ in $(seq 1 40); do
    if docker exec "$PG_NAME" pg_isready -U "$PG_USER" -d "$PG_DB" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  log "ERROR: Postgres 启动超时"
  return 1
}

start_llm() {
  docker rm -f "$LLM_NAME" neigong-demo-erp >/dev/null 2>&1 || true
  docker run -d --name "$LLM_NAME" \
    --network "$NET" \
    --restart unless-stopped \
    --memory 32m \
    -e LLM_ADDR=0.0.0.0:9001 \
    "$LLM_IMAGE" >/dev/null
}

start_redmine() {
  docker rm -f "$REDMINE_NAME" >/dev/null 2>&1 || true
  mkdir -p "$DATA_DIR/redmine-cfg"
  cp "$BASE/redmine/config.ru" "$DATA_DIR/redmine-cfg/config.ru"
  cp "$BASE/redmine/additional_environment.rb" "$DATA_DIR/redmine-cfg/additional_environment.rb"
  chmod 666 "$DATA_DIR/redmine-cfg/config.ru" "$DATA_DIR/redmine-cfg/additional_environment.rb"
  docker run -d --name "$REDMINE_NAME" \
    --network "$NET" \
    --restart unless-stopped \
    --memory 384m \
    -p "127.0.0.1:${PORT_REDMINE}:3000" \
    -e "RAILS_RELATIVE_URL_ROOT=$REDMINE_PREFIX" \
    -e "REDMINE_SECRET_KEY_BASE=$REDMINE_SECRET_KEY_BASE" \
    -e "SECRET_KEY_BASE=$REDMINE_SECRET_KEY_BASE" \
    -v "$DATA_DIR/redmine-sqlite:/usr/src/redmine/sqlite" \
    -v "$DATA_DIR/redmine-files:/usr/src/redmine/files" \
    -v "$DATA_DIR/redmine-cfg/config.ru:/usr/src/redmine/config.ru" \
    -v "$DATA_DIR/redmine-cfg/additional_environment.rb:/usr/src/redmine/config/additional_environment.rb" \
    -v "$BASE/redmine/seed.rb:/tmp/redmine-seed.rb:ro" \
    "$REDMINE_IMAGE" >/dev/null
  wait_http "http://127.0.0.1:${PORT_REDMINE}${REDMINE_PREFIX}/" "Redmine 6" 90
}

seed_redmine_and_get_key() {
  docker cp "$BASE/redmine/seed.rb" "${REDMINE_NAME}:/tmp/redmine-seed.rb"
  local out
  out="$(docker exec "$REDMINE_NAME" bundle exec rails runner /tmp/redmine-seed.rb 2>&1)"
  local line
  line="$(echo "$out" | grep '^SEED_JSON=' | tail -n 1 || true)"
  if [[ -z "$line" ]]; then
    log "ERROR: Redmine 6 seed.rb 未输出 SEED_JSON:"
    echo "$out" | tail -n 30 >&2
    return 1
  fi
  local key
  key="$(echo "${line#SEED_JSON=}" | sed -n 's/.*"admin_api_key":"\([^"]*\)".*/\1/p')"
  if [[ -z "$key" ]]; then
    log "ERROR: 无法从 Redmine SEED_JSON 提取 admin_api_key: $line"
    return 1
  fi
  echo "$key"
}

start_gitea() {
  docker rm -f "$GITEA_NAME" >/dev/null 2>&1 || true
  docker run -d --name "$GITEA_NAME" \
    --network "$NET" \
    --restart unless-stopped \
    --memory 224m \
    -p "127.0.0.1:${PORT_GITEA}:3000" \
    -e GITEA__database__DB_TYPE=sqlite3 \
    -e GITEA__security__INSTALL_LOCK=true \
    -e "GITEA__security__SECRET_KEY=$GITEA_SECRET_KEY" \
    -e "GITEA__server__ROOT_URL=$GITEA_ROOT_URL" \
    -e GITEA__server__HTTP_PORT=3000 \
    -e GITEA__server__DISABLE_SSH=true \
    -e GITEA__service__DISABLE_REGISTRATION=true \
    -e GITEA__service__REQUIRE_SIGNIN_VIEW=false \
    -e GITEA__actions__ENABLED=false \
    -v "$DATA_DIR/gitea-data:/var/lib/gitea" \
    -v "$DATA_DIR/gitea-config:/etc/gitea" \
    "$GITEA_IMAGE" >/dev/null
  wait_http "http://127.0.0.1:${PORT_GITEA}/api/v1/version" "Gitea 1.22" 45
}

ensure_gitea_token() {
  docker exec "$GITEA_NAME" gitea admin user create \
    --admin \
    --username "$GITEA_OWNER" \
    --password "$GITEA_ADMIN_PASS" \
    --email "dev@xinghe-demo.local" \
    --must-change-password=false >/dev/null 2>&1 || true

  local token_name="neigong-demo-$(date +%s)"
  local raw_token
  raw_token="$(docker exec "$GITEA_NAME" gitea admin user generate-access-token \
    --username "$GITEA_OWNER" \
    --token-name "$token_name" \
    --scopes all \
    --raw 2>/dev/null | tr -d '\r\n' | awk '{print $NF}')"
  if [[ -z "$raw_token" ]]; then
    log "ERROR: 生成 Gitea PAT 失败"
    return 1
  fi
  echo "$raw_token"
}

start_live_server() {
  docker rm -f "$SEED_SRV_NAME" "$SRV_NAME" >/dev/null 2>&1 || true
  docker run -d --name "$SRV_NAME" \
    --network "$NET" \
    --restart unless-stopped \
    --memory 256m \
    -p "127.0.0.1:${PORT_NEIGONG}:8080" \
    -e "DSH_NEIGONG_DSN=postgres://${PG_USER}:${DEMO_PG_PASS}@${PG_NAME}:5432/${PG_DB}?sslmode=disable" \
    -e "DSH_NEIGONG_SECRET_KEY=$DEMO_SECRET_KEY" \
    -e "DSH_NEIGONG_PUBLIC_URL=$DEMO_PUBLIC_URL" \
    -e "DSH_NEIGONG_COOKIE_SECURE=$DEMO_COOKIE_SECURE" \
    -e "DSH_NEIGONG_BOOTSTRAP_ADMIN=$DEMO_ADMIN_USER" \
    -e "DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD=$DEMO_ADMIN_PASS" \
    -e DSH_NEIGONG_DEMO_MODE=true \
    -e "DSH_NEIGONG_DEMO_RESET=$DEMO_RESET_LABEL" \
    -e "DSH_NEIGONG_DEMO_RESET_EVERY=$DEMO_RESET_EVERY" \
    -e "DSH_NEIGONG_DEMO_STATS_FILE=/stats/demo-events.jsonl" \
    -e "DSH_NEIGONG_DEMO_ALLOWED_HOSTS=${LLM_NAME}:9001,${REDMINE_NAME}:3000,${GITEA_NAME}:3000" \
    -e "DSH_NEIGONG_DEMO_SYSTEMS=$DEMO_SYSTEMS_JSON" \
    -v "$DATA_DIR/neigong:/data" \
    -v "$STATS_DIR:/stats" \
    "$NEIGONG_IMAGE" >/dev/null
  wait_http "http://127.0.0.1:${PORT_NEIGONG}/healthz" "dsh-neigong (live)" 45
}

run_seed() {
  local redmine_key gitea_token
  log "正在灌入 Redmine 6 真实企业项目、用户、工单与甘特图数据..."
  redmine_key="$(seed_redmine_and_get_key)"
  log "已获取 Redmine 6 API Key（长度 ${#redmine_key}）"

  gitea_token="$(ensure_gitea_token)"
  log "已签发 Gitea 1.22 托管 PAT（长度 ${#gitea_token}）"

  docker rm -f "$SRV_NAME" "$SEED_SRV_NAME" >/dev/null 2>&1 || true
  docker run -d --name "$SEED_SRV_NAME" \
    --network "$NET" \
    --memory 256m \
    -p "127.0.0.1:${PORT_SEED}:8080" \
    -e "DSH_NEIGONG_DSN=postgres://${PG_USER}:${DEMO_PG_PASS}@${PG_NAME}:5432/${PG_DB}?sslmode=disable" \
    -e "DSH_NEIGONG_SECRET_KEY=$DEMO_SECRET_KEY" \
    -e "DSH_NEIGONG_PUBLIC_URL=$DEMO_PUBLIC_URL" \
    -e DSH_NEIGONG_COOKIE_SECURE=false \
    -e "DSH_NEIGONG_BOOTSTRAP_ADMIN=$DEMO_ADMIN_USER" \
    -e "DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD=$DEMO_ADMIN_PASS" \
    -e DSH_NEIGONG_DEMO_MODE=false \
    -v "$DATA_DIR/neigong:/data" \
    "$NEIGONG_IMAGE" >/dev/null

  wait_http "http://127.0.0.1:${PORT_SEED}/healthz" "dsh-neigong (seeder)" 45

  docker run --rm --network "$NET" \
    -v "$BASE/seed-demo.mjs:/seed.mjs:ro" \
    -e "NEIGONG_URL=http://${SEED_SRV_NAME}:8080" \
    -e "ADMIN_USER=$DEMO_ADMIN_USER" \
    -e "ADMIN_PASSWORD=$DEMO_ADMIN_PASS" \
    -e "LLM_FETCH_URL=http://${LLM_NAME}:9001" \
    -e "LLM_INTERNAL_URL=http://${LLM_NAME}:9001" \
    -e "REDMINE_FETCH_URL=http://${REDMINE_NAME}:3000${REDMINE_PREFIX}" \
    -e "REDMINE_INTERNAL_URL=http://${REDMINE_NAME}:3000${REDMINE_PREFIX}" \
    -e "REDMINE_API_KEY=$redmine_key" \
    -e "GITEA_FETCH_URL=http://${GITEA_NAME}:3000" \
    -e "GITEA_INTERNAL_URL=http://${GITEA_NAME}:3000" \
    -e "GITEA_TOKEN=$gitea_token" \
    -e "GITEA_OWNER=$GITEA_OWNER" \
    "$NODE_IMAGE" node /seed.mjs

  docker rm -f "$SEED_SRV_NAME" >/dev/null 2>&1 || true
  start_live_server
}

cmd_start() {
  ensure_dirs_and_net
  log "并行启动 Postgres / demo-llm / Redmine 6 / Gitea 1.22..."
  start_pg & local p1=$!
  start_llm & local p2=$!
  start_redmine & local p3=$!
  start_gitea & local p4=$!
  wait "$p1" "$p2" "$p3" "$p4"
  start_live_server
  log "✅ 启动完成"
}

cmd_stop() {
  docker rm -f "$SRV_NAME" "$SEED_SRV_NAME" "$REDMINE_NAME" "$GITEA_NAME" "$LLM_NAME" neigong-demo-erp "$PG_NAME" >/dev/null 2>&1 || true
  log "✅ 已停止全部体验站容器"
}

cmd_seed() {
  ensure_dirs_and_net
  run_seed
  log "✅ 初始化并切换至公开体验站安全锁模式完成"
}

cmd_reset() {
  log "开始重置公开体验站（清空数据库、Redmine 6 与 Gitea 1.22 实例）..."
  docker rm -f "$SRV_NAME" "$SEED_SRV_NAME" "$REDMINE_NAME" "$GITEA_NAME" "$LLM_NAME" neigong-demo-erp "$PG_NAME" >/dev/null 2>&1 || true
  rm -rf "$DATA_DIR/pg" "$DATA_DIR/neigong" "$DATA_DIR/gitea-data" "$DATA_DIR/gitea-config" "$DATA_DIR/redmine-sqlite" "$DATA_DIR/redmine-files"
  ensure_dirs_and_net
  log "并行启动 Postgres / demo-llm / Redmine 6 / Gitea 1.22..."
  start_pg & local p1=$!
  start_llm & local p2=$!
  start_redmine & local p3=$!
  start_gitea & local p4=$!
  wait "$p1" "$p2" "$p3" "$p4"
  run_seed
  log "✅ 体验站重置完成（下次自动重置周期：$DEMO_RESET_LABEL）"
}

cmd_status() {
  docker ps --filter "name=neigong-demo-" --format "table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}"
  echo "--- Health Checks ---"
  printf "dsh-neigong (:%s): " "$PORT_NEIGONG"; curl -fsS "http://127.0.0.1:${PORT_NEIGONG}/healthz" || echo "DOWN"; echo
  printf "redmine 6   (:%s): " "$PORT_REDMINE"; curl -fsS -o /dev/null -w "HTTP %{http_code}" "http://127.0.0.1:${PORT_REDMINE}${REDMINE_PREFIX}/" || echo "DOWN"; echo
  printf "gitea 1.22  (:%s): " "$PORT_GITEA";   curl -fsS "http://127.0.0.1:${PORT_GITEA}/api/v1/version" || echo "DOWN"; echo
}

exec 9>"$LOCK_FILE"
flock -w 180 9

case "${1:-status}" in
  start)  cmd_start ;;
  stop)   cmd_stop ;;
  seed)   cmd_seed ;;
  reset)  cmd_reset ;;
  status) cmd_status ;;
  *)
    echo "用法: $0 {start|stop|seed|reset|status}" >&2
    exit 1
    ;;
esac
