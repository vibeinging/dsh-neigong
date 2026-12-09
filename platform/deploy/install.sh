#!/usr/bin/env sh
# dsh-neigong 安装 / 升级脚本，在离线安装包解压目录里执行。
#
#   ./install.sh pg        dsh-neigong + PostgreSQL 容器（默认）
#   ./install.sh external  只起 dsh-neigong，连接已有数据库：先在 .env 里填 DSH_NEIGONG_DSN
#
# 第一次执行会生成 .env（主密钥、管理员密码），之后再执行只做升级：载入新镜像并重建容器。
# .env 里的 DSH_NEIGONG_SECRET_KEY 丢了，已存的上游模型 key 就解不开了，请和数据库一起备份。
set -eu
cd "$(dirname "$0")"

db="${1:-}"
if [ -f .env ] && [ -z "$db" ]; then
  db="$(sed -n 's/^DSH_NEIGONG_DB=//p' .env)"
fi
# 旧安装包生成的 .env 里是 tidb / oceanbase：升级时一律归到 pg
case "$db" in
  tidb|oceanbase) db=pg ;;
esac
db="${db:-pg}"
case "$db" in
  pg) files="compose.yml:compose.pg.yml" ;;
  external) files="compose.yml" ;;
  *) echo "用法：$0 [pg|external]" >&2; exit 2 ;;
esac

command -v docker >/dev/null || { echo "需要先安装 docker" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "需要 docker compose v2（docker compose 子命令）" >&2; exit 1; }

version="$(tr -d ' \t\r\n' < VERSION 2>/dev/null || echo latest)"
pg_version="$(tr -d ' \t\r\n' < POSTGRES_VERSION 2>/dev/null || true)"
if [ -f images.tar.gz ]; then
  echo "· 载入镜像（离线包）"
  gunzip -c images.tar.gz | docker load
fi
if [ -n "${DSH_NEIGONG_IMAGE:-}" ]; then
  image="$DSH_NEIGONG_IMAGE"
elif [ -f images.tar.gz ] || docker image inspect "dsh-neigong:$version" >/dev/null 2>&1; then
  image="dsh-neigong:$version"
else
  image="ghcr.io/vibeinging/dsh-neigong:$version"
fi

rand() { head -c 64 /dev/urandom | od -An -tx1 | tr -d ' \n' | cut -c1-"$1"; }

set_env() {
  key="$1"
  val="$2"
  umask 077
  if grep -q "^${key}=" .env; then
    awk -v k="$key" -v v="$val" 'index($0, k "=") == 1 { print k "=" v; next } { print }' .env > .env.tmp
    mv .env.tmp .env
  else
    printf '%s=%s\n' "$key" "$val" >> .env
  fi
  chmod 600 .env
}

if [ ! -f .env ]; then
  existing_containers="$(docker compose -p dsh-neigong ps -aq 2>/dev/null)" || existing_containers=""
  existing_volumes="$(docker volume ls -q --filter label=com.docker.compose.project=dsh-neigong 2>/dev/null)" || existing_volumes=""
  if [ -n "$existing_containers" ] || [ -n "$existing_volumes" ]; then
    if [ "${DSH_NEIGONG_FORCE_INSTALL:-}" = 1 ]; then
      echo "警告：DSH_NEIGONG_FORCE_INSTALL=1，忽略主机上已有的 dsh-neigong 容器/数据卷，仍按首次安装继续。" >&2
      echo "      新生成的 DSH_NEIGONG_SECRET_KEY 解不开旧实例已加密的上游 key / 连接凭据；继续会接管旧的容器与数据卷。" >&2
    else
      echo "主机上已有 dsh-neigong（数据卷仍在）：请到原安装目录升级，或先迁移 .env。" >&2
      echo "  在这里继续会生成新的主密钥，却接管旧的容器与数据卷，已加密的上游 key / 连接凭据将无法解密。" >&2
      echo "  确认新建请设 DSH_NEIGONG_FORCE_INSTALL=1（会继续使用旧数据卷，请先备份 .env 与数据库）。" >&2
      echo "  查看：docker compose -p dsh-neigong ps -a；docker volume ls --filter label=com.docker.compose.project=dsh-neigong" >&2
      exit 1
    fi
  fi
fi

if [ ! -f .env ]; then
  echo "· 生成 .env"
  admin_pw="$(rand 20)"
  umask 077
  {
    echo "# 由 install.sh 生成。DSH_NEIGONG_SECRET_KEY 加密存库的上游 key，请和数据库一起备份。"
    echo "DSH_NEIGONG_DB=$db"
    echo "COMPOSE_FILE=$files"
    echo "DSH_NEIGONG_IMAGE=$image"
    echo "DSH_NEIGONG_SECRET_KEY=$(head -c 32 /dev/urandom | base64)"
    echo "DSH_NEIGONG_BOOTSTRAP_ADMIN=admin"
    echo "DSH_NEIGONG_BOOTSTRAP_ADMIN_PASSWORD=$admin_pw"
    echo "# 员工访问的地址；部署在 HTTPS 反向代理后面时改成 https://… 并打开 COOKIE_SECURE"
    echo "DSH_NEIGONG_PUBLIC_URL="
    echo "DSH_NEIGONG_COOKIE_SECURE=false"
    echo "DSH_NEIGONG_PORT=8080"
    if [ "$db" = pg ]; then
      echo "# compose 里 PostgreSQL 的超级用户密码（hex，可直接拼进 DSN）"
      echo "POSTGRES_USER=dsh_ent"
      echo "POSTGRES_PASSWORD=$(rand 24)"
      if [ -n "$pg_version" ]; then
        echo "POSTGRES_VERSION=$pg_version"
      fi
    fi
    if [ "$db" = external ]; then
      echo "# 例：postgres://dsh_ent:password@pg-host:5432/dsh_ent?sslmode=disable"
      echo "DSH_NEIGONG_DSN="
    fi
  } > .env
  echo "  初始管理员：admin / $admin_pw （登录后请修改）"
else
  # 升级：同步镜像版本、数据库模式与 compose 文件列表，确保后续无参数升级沿用最新模式
  set_env DSH_NEIGONG_IMAGE "$image"
  set_env DSH_NEIGONG_DB "$db"
  set_env COMPOSE_FILE "$files"
  if [ "$db" = pg ] && [ -n "$pg_version" ]; then
    set_env POSTGRES_VERSION "$pg_version"
  fi
  if [ "$db" = external ] && ! grep -q '^DSH_NEIGONG_DSN=' .env; then
    umask 077
    {
      echo "# 例：postgres://dsh_ent:password@pg-host:5432/dsh_ent?sslmode=disable"
      echo "DSH_NEIGONG_DSN="
    } >> .env
    chmod 600 .env
  fi
fi

if [ "$db" = pg ] && ! grep -q '^POSTGRES_PASSWORD=.' .env; then
  # 从旧数据库（tidb/oceanbase 包）升级：补 PostgreSQL 的账号配置；旧库数据不自动迁移
  umask 077
  {
    echo "# compose 里 PostgreSQL 的超级用户密码（hex，可直接拼进 DSN）"
    echo "POSTGRES_USER=dsh_ent"
    echo "POSTGRES_PASSWORD=$(rand 24)"
  } >> .env
fi

if [ "$db" = external ] && ! grep -q '^DSH_NEIGONG_DSN=.' .env; then
  echo "external 模式需要先在 .env 里填 DSH_NEIGONG_DSN，然后重新执行 $0" >&2
  exit 1
fi

echo "· 启动（${files}）"
docker compose up -d

port="$(sed -n 's/^DSH_NEIGONG_PORT=//p' .env)"
port="${port:-8080}"
printf "· 等待 dsh-neigong 就绪"
i=0
until wget -qO- "http://127.0.0.1:$port/healthz" >/dev/null 2>&1 || curl -fs "http://127.0.0.1:$port/healthz" >/dev/null 2>&1; do
  i=$((i + 1))
  if [ $i -gt 200 ]; then
    echo; echo "等待超时，查看日志：docker compose logs dsh-neigong" >&2
    exit 1
  fi
  printf "."
  sleep 5
done
echo
echo "dsh-neigong 已启动：http://<本机地址>:$port"
