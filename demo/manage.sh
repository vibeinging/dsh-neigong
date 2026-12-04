#!/usr/bin/env bash
# 公开体验站全栈运维脚本（纯 docker 命令，并行启动提速，零 docker compose 依赖）
# 管理 5 个隔离容器（两套现代官方原版开源系统，零自写 mock 网页）：
#   - neigong-demo-postgres (PostgreSQL 17)
#   - neigong-demo-nocodb   (官方原版 NocoDB 企业业务台 / 多维库，免登 Shared Base)
#   - neigong-demo-gitea    (官方原版 Gitea 1.22 研发代码与工单，挂在 /demo-gitea/)
#   - neigong-demo-llm      (纯内网 2MB 零成本演示模型，仅供 ⌘J 助手，不对外暴露)
#   - neigong-demo-server   (内功台单容器，公开体验站防打架安全锁开启)
#
# 用法：./manage.sh {start|stop|seed|reset|status}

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
NEIGONG_IMAGE="${NEIGONG_IMAGE:-${DSH_NEIGONG_IMAGE:-ghcr.io/vibeinging/dsh-neigong:v0.1.3}}"
LLM_IMAGE="${LLM_IMAGE:-dsh-neigong-demo-llm:v0.1.2}"
NOCODB_IMAGE="${NOCODB_IMAGE:-nocodb/nocodb:latest}"
GITEA_IMAGE="${GITEA_IMAGE:-gitea/gitea:1.22-rootless}"
PG_IMAGE="${PG_IMAGE:-postgres:17-alpine}"
NODE_IMAGE="${NODE_IMAGE:-node:22-bookworm-slim}"

PG_NAME="neigong-demo-postgres"
LLM_NAME="neigong-demo-llm"
NOCODB_NAME="neigong-demo-nocodb"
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

NOCODB_EMAIL="${NOCODB_EMAIL:-admin@xinghe.local}"
NOCODB_PASSWORD="${NOCODB_PASSWORD:-XingheNoco2026!}"
GITEA_SECRET_KEY="${GITEA_SECRET_KEY:-neigong-demo-gitea-secret-key-2026}"
GITEA_OWNER="${GITEA_OWNER:-xinghe-dev}"
GITEA_ADMIN_PASS="${GITEA_ADMIN_PASS:-XingheGiteaDemo2026!}"
GITEA_ROOT_URL="${GITEA_ROOT_URL:-${DEMO_PUBLIC_URL%/}/demo-gitea/}"

PORT_NEIGONG="${PORT_NEIGONG:-8091}"
PORT_GITEA="${PORT_GITEA:-8093}"
PORT_NOCODB="${PORT_NOCODB:-8094}"
PORT_SEED="${PORT_SEED:-18091}"

DATA_DIR="${DEMO_DATA_DIR:-$BASE/data}"
STATS_DIR="${DEMO_STATS_DIR:-$BASE/stats}"
LOCK_FILE="${DEMO_LOCK_FILE:-$BASE/.manage.lock}"
SHARE_FILE="$DATA_DIR/nocodb-share-path.txt"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"
}

build_demo_systems_json() {
  local noco_url="/demo-nocodb/"
  if [[ -f "$SHARE_FILE" ]]; then
    local sp
    sp="$(tr -d '\r\n' < "$SHARE_FILE")"
    if [[ -n "$sp" ]]; then
      noco_url="$sp"
    fi
  fi
  printf '[{"name":"NocoDB 企业业务台（采购库存与供应商）","tag":"开源多维库 · 免登直达","url":"%s","desc":"零改源码运行官方 NocoDB（采购库存预警 / 供应商比价 / 请购申请），托管 xc-token + 写前人工确认"},{"name":"Gitea 1.22（内网代码、PR 与研发工单）","tag":"研发效能 · 直达项目","url":"/demo-gitea/xinghe-dev/erp-procurement-service","desc":"3 个真实业务代码库（Go 采购风控 / Python 财务对账 / IT 排障手册），含真实代码 Diff PR 与 13 条故障单"}]' "$noco_url"
}

ensure_dirs_and_net() {
  mkdir -p "$DATA_DIR/pg" "$DATA_DIR/neigong" "$DATA_DIR/gitea-data" "$DATA_DIR/gitea-config" "$DATA_DIR/nocodb" "$STATS_DIR"
  chown -R 10001:10001 "$DATA_DIR/neigong" "$STATS_DIR" 2>/dev/null || true
  chown -R 1000:1000 "$DATA_DIR/gitea-data" "$DATA_DIR/gitea-config" 2>/dev/null || true
  docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
}

wait_http() {
  local url="$1" name="$2" tries="${3:-70}"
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
  docker rm -f "$LLM_NAME" neigong-demo-erp neigong-demo-redmine >/dev/null 2>&1 || true
  # 真实上游大模型 API Key 仅注入到内部隔离的 demo-llm 容器，绝不传入 dsh-neigong、数据库或客户端
  docker run -d --name "$LLM_NAME" \
    --network "$NET" \
    --restart unless-stopped \
    --memory 64m \
    -e LLM_ADDR=0.0.0.0:9001 \
    -e "REAL_LLM_BASE_URL=${REAL_LLM_BASE_URL:-}" \
    -e "REAL_LLM_API_KEY=${REAL_LLM_API_KEY:-}" \
    -e "REAL_LLM_MODEL=${REAL_LLM_MODEL:-deepseek-chat}" \
    -e "REAL_LLM_INPUT_FEN_PER_M=${REAL_LLM_INPUT_FEN_PER_M:-200}" \
    -e "REAL_LLM_OUTPUT_FEN_PER_M=${REAL_LLM_OUTPUT_FEN_PER_M:-800}" \
    -e "REAL_LLM_GLOBAL_DAILY_FEN=${REAL_LLM_GLOBAL_DAILY_FEN:-500}" \
    -e "REAL_LLM_USER_DAILY_FEN=${REAL_LLM_USER_DAILY_FEN:-200}" \
    -e "REAL_LLM_ADMIN_DAILY_FEN=${REAL_LLM_ADMIN_DAILY_FEN:-500}" \
    -e "REAL_LLM_IP_DAILY_FEN=${REAL_LLM_IP_DAILY_FEN:-100}" \
    -e "REAL_LLM_IP_RPM=${REAL_LLM_IP_RPM:-6}" \
    -e "REAL_LLM_IP_RPH=${REAL_LLM_IP_RPH:-30}" \
    -e "REAL_LLM_IP_MAX_CONCURRENT=${REAL_LLM_IP_MAX_CONCURRENT:-1}" \
    -e "REAL_LLM_GLOBAL_MAX_CONCURRENT=${REAL_LLM_GLOBAL_MAX_CONCURRENT:-5}" \
    -e "REAL_LLM_MAX_OUTPUT_TOKENS=${REAL_LLM_MAX_OUTPUT_TOKENS:-1200}" \
    -e "REAL_LLM_REQUIRE_PRODUCT_TOOLS=${REAL_LLM_REQUIRE_PRODUCT_TOOLS:-true}" \
    -e "REAL_LLM_ALLOW_EXTERNAL_CLIENT=${REAL_LLM_ALLOW_EXTERNAL_CLIENT:-false}" \
    "$LLM_IMAGE" >/dev/null
}

start_nocodb() {
  docker rm -f "$NOCODB_NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NOCODB_NAME" \
    --network "$NET" \
    --restart unless-stopped \
    --memory 768m \
    -p "127.0.0.1:${PORT_NOCODB}:8080" \
    -e NODE_OPTIONS="--max-old-space-size=640" \
    -e "NC_PUBLIC_URL=$DEMO_PUBLIC_URL" \
    -e NC_DISABLE_TELE=true \
    -v "$DATA_DIR/nocodb:/usr/app/data" \
    "$NOCODB_IMAGE" >/dev/null
  wait_http "http://127.0.0.1:${PORT_NOCODB}/api/v1/health" "NocoDB" 75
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
  local systems_json
  systems_json="${DSH_NEIGONG_DEMO_SYSTEMS:-$(build_demo_systems_json)}"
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
    -e "DSH_NEIGONG_DEMO_ALLOWED_HOSTS=${LLM_NAME}:9001,${NOCODB_NAME}:8080,${GITEA_NAME}:3000" \
    -e "DSH_NEIGONG_DEMO_SYSTEMS=$systems_json" \
    -v "$DATA_DIR/neigong:/data" \
    -v "$STATS_DIR:/stats" \
    "$NEIGONG_IMAGE" >/dev/null
  wait_http "http://127.0.0.1:${PORT_NEIGONG}/healthz" "dsh-neigong (live)" 45
}

run_seed() {
  local gitea_token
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
    -v "$DATA_DIR:/out" \
    -e "NEIGONG_URL=http://${SEED_SRV_NAME}:8080" \
    -e "DEMO_PUBLIC_URL=$DEMO_PUBLIC_URL" \
    -e "ADMIN_USER=$DEMO_ADMIN_USER" \
    -e "ADMIN_PASSWORD=$DEMO_ADMIN_PASS" \
    -e "LLM_FETCH_URL=http://${LLM_NAME}:9001" \
    -e "LLM_INTERNAL_URL=http://${LLM_NAME}:9001" \
    -e "NOCODB_FETCH_URL=http://${NOCODB_NAME}:8080" \
    -e "NOCODB_INTERNAL_URL=http://${NOCODB_NAME}:8080" \
    -e "NOCODB_EMAIL=$NOCODB_EMAIL" \
    -e "NOCODB_PASSWORD=$NOCODB_PASSWORD" \
    -e "NOCODB_SHARE_OUT=/out/nocodb-share-path.txt" \
    -e "GITEA_FETCH_URL=http://${GITEA_NAME}:3000" \
    -e "GITEA_INTERNAL_URL=http://${GITEA_NAME}:3000" \
    -e "GITEA_TOKEN=$gitea_token" \
    -e "GITEA_OWNER=$GITEA_OWNER" \
    -e "DEMO_MODEL_INPUT_FEN_PER_M=${REAL_LLM_INPUT_FEN_PER_M:-200}" \
    -e "DEMO_MODEL_OUTPUT_FEN_PER_M=${REAL_LLM_OUTPUT_FEN_PER_M:-800}" \
    -e "DEMO_USER_COST_LIMIT_FEN=${DEMO_USER_COST_LIMIT_FEN:-200}" \
    -e "DEMO_ADMIN_COST_LIMIT_FEN=${DEMO_ADMIN_COST_LIMIT_FEN:-5000}" \
    -e "DEMO_USER_TOKEN_LIMIT=${DEMO_USER_TOKEN_LIMIT:-500000}" \
    "$NODE_IMAGE" node /seed.mjs

  # 更新 Nginx /demo-nocodb/ 直达公开业务库的跳转配置（若已配置 include）
  if [[ -f "$SHARE_FILE" ]]; then
    local sp
    sp="$(tr -d '\r\n' < "$SHARE_FILE")"
    if [[ -n "$sp" ]]; then
      cat >"$DATA_DIR/nocodb-redirect.conf" <<EOF
location = /demo-nocodb { return 302 ${DEMO_PUBLIC_URL%/}${sp}; }
location = /demo-nocodb/ { return 302 ${DEMO_PUBLIC_URL%/}${sp}; }
EOF
      nginx -t >/dev/null 2>&1 && systemctl reload nginx 2>/dev/null || true
    fi
  fi

  docker rm -f "$SEED_SRV_NAME" >/dev/null 2>&1 || true
  start_live_server
}

cmd_start() {
  ensure_dirs_and_net
  log "并行启动 Postgres / demo-llm / NocoDB / Gitea 1.22..."
  start_pg & local p1=$!
  start_llm & local p2=$!
  start_nocodb & local p3=$!
  start_gitea & local p4=$!
  wait "$p1" "$p2" "$p3" "$p4"
  start_live_server
  log "✅ 启动完成"
}

cmd_stop() {
  docker rm -f "$SRV_NAME" "$SEED_SRV_NAME" "$NOCODB_NAME" "$GITEA_NAME" "$LLM_NAME" neigong-demo-redmine neigong-demo-erp "$PG_NAME" >/dev/null 2>&1 || true
  log "✅ 已停止全部体验站容器"
}

cmd_seed() {
  ensure_dirs_and_net
  run_seed
  log "✅ 初始化并切换至公开体验站安全锁模式完成"
}

cmd_reset() {
  log "开始重置公开体验站（清空数据库、NocoDB 与 Gitea 1.22 实例）..."
  docker rm -f "$SRV_NAME" "$SEED_SRV_NAME" "$NOCODB_NAME" "$GITEA_NAME" "$LLM_NAME" neigong-demo-redmine neigong-demo-erp "$PG_NAME" >/dev/null 2>&1 || true
  rm -rf "$DATA_DIR/pg" "$DATA_DIR/neigong" "$DATA_DIR/gitea-data" "$DATA_DIR/gitea-config" "$DATA_DIR/nocodb" "$SHARE_FILE"
  ensure_dirs_and_net
  log "并行启动 Postgres / demo-llm / NocoDB / Gitea 1.22..."
  start_pg & local p1=$!
  start_llm & local p2=$!
  start_nocodb & local p3=$!
  start_gitea & local p4=$!
  wait "$p1" "$p2" "$p3" "$p4"
  run_seed
  log "✅ 体验站重置完成（下次自动重置周期：$DEMO_RESET_LABEL）"
}

cmd_status() {
  docker ps --filter "name=neigong-demo-" --format "table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}"
  echo "--- Health Checks ---"
  printf "dsh-neigong (:%s): " "$PORT_NEIGONG"; curl -fsS "http://127.0.0.1:${PORT_NEIGONG}/healthz" || echo "DOWN"; echo
  printf "nocodb      (:%s): " "$PORT_NOCODB";  curl -fsS "http://127.0.0.1:${PORT_NOCODB}/api/v1/health" || echo "DOWN"; echo
  printf "gitea 1.22  (:%s): " "$PORT_GITEA";   curl -fsS "http://127.0.0.1:${PORT_GITEA}/api/v1/version" || echo "DOWN"; echo
}

cmd_budget() {
  docker run --rm --network "$NET" curlimages/curl:8.11.1 -fsS "http://${LLM_NAME}:9001/internal/budget" 2>/dev/null \
    || docker run --rm --network "$NET" "$NODE_IMAGE" node -e "fetch('http://${LLM_NAME}:9001/internal/budget').then(r=>r.text()).then(t=>console.log(JSON.stringify(JSON.parse(t),null,2)))"
}

exec 9>"$LOCK_FILE"
flock -w 180 9

case "${1:-status}" in
  start)  cmd_start ;;
  stop)   cmd_stop ;;
  seed)   cmd_seed ;;
  reset)  cmd_reset ;;
  status) cmd_status ;;
  budget) cmd_budget ;;
  *)
    echo "用法: $0 {start|stop|seed|reset|status|budget}" >&2
    exit 1
    ;;
esac
