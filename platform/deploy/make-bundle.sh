#!/usr/bin/env bash
# 生成离线安装包：dsh-neigong 镜像 + 数据库镜像 + compose + 安装脚本 + 静态二进制。
#
#   deploy/make-bundle.sh <版本> [amd64|arm64]
#   WITH_DB="" deploy/make-bundle.sh v0.1.0 arm64    # 不带数据库镜像（external 模式）
#
# 产物：deploy/out/dsh-neigong-<版本>-linux-<架构>.tar.gz
set -euo pipefail
cd "$(dirname "$0")/.."

version="${1:?用法：$0 <版本> [amd64|arm64]}"
arch="${2:-amd64}"
with_db="${WITH_DB-pg}"
pg_version="${POSTGRES_VERSION:-17-alpine}"
name="dsh-neigong-$version-linux-$arch"
out="deploy/out/$name"

rm -rf "$out" && mkdir -p "$out"

echo "· 构建 dsh-neigong 镜像（linux/${arch}）"
docker buildx build --platform "linux/$arch" --build-arg VERSION="$version" -t "dsh-neigong:$version" --load .

images=("dsh-neigong:$version")
bundled_pg=0
for db in $with_db; do
  case "$db" in
    pg)
      images+=("postgres:$pg_version")
      bundled_pg=1
      ;;
    *) echo "未知数据库 $db" >&2; exit 2 ;;
  esac
done
for img in "${images[@]:1}"; do
  echo "· 拉取 $img"
  docker pull --platform "linux/$arch" "$img"
done
echo "· 导出镜像"
docker save "${images[@]}" | gzip > "$out/images.tar.gz"

echo "· 静态二进制（不用 docker 时配合 systemd 使用）"
make release VERSION="$version"
cp "dist/dsh-neigong-linux-$arch" "$out/dsh-neigong"

cp deploy/compose.yml deploy/compose.pg.yml deploy/install.sh "$out/"
mkdir -p "$out/systemd" && cp deploy/systemd/* "$out/systemd/"
cp deploy/README.md "$out/README.md"
echo "$version" > "$out/VERSION"
if [ "$bundled_pg" -eq 1 ]; then
  echo "$pg_version" > "$out/POSTGRES_VERSION"
fi
(cd "$out" && sha256sum images.tar.gz dsh-neigong > SHA256SUMS)

tar -C deploy/out -czf "deploy/out/$name.tar.gz" "$name"
echo "deploy/out/$name.tar.gz"
