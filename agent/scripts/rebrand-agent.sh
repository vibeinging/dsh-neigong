#!/bin/sh
# vex-agent 品牌改名脚本：把上游 DeepSeek Harness 的用户可见标识替换为 vex。
# 可重复执行（幂等）。同步上游后重跑一遍即可恢复品牌。
# 映射表与「不动清单」见 VEX-CHANGES.md。
#
# 用法：仓库根目录执行  sh scripts/rebrand-agent.sh
set -eu

# 不碰：git、依赖、vendor（上游 vendored 包）、构建产物、许可与品牌规范文件（保留上游原文）、本脚本与账本
EXCLUDES='-name .git -prune -o -name node_modules -prune -o -name vendor -prune -o -name dist -prune -o -name lib -prune -o -name .mimosa -prune -o -name rebrand-agent.sh -prune -o -name VEX-CHANGES.md -prune -o -name LICENSE -prune -o -name LICENSE.* -prune -o -name THIRD_PARTY_NOTICES.md -prune -o -name BRAND_GUIDELINES.md -prune -o -name BRAND_GUIDELINES.zh.md -prune -o'

# 21k 文件展开会超 ARG_MAX，一律走 find 管道逐文件处理
collect() {
  find . \( $EXCLUDES -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.mjs' -o -name '*.js' \
    -o -name '*.json' -o -name '*.yaml' -o -name '*.yml' -o -name '*.md' -o -name '*.html' -o -name '*.css' \) -print \)
}

step() { echo "== $1"; }

step "0. 保护上游出处（仓库 URL 照实保留）"
collect | while read -r f; do
  grep -q 'deepseek-ai/deepseek-harness' "$f" 2>/dev/null || continue
  sed -i '' 's|deepseek-ai/deepseek-harness|__UPSTREAM_REPO__|g' "$f"
done

step "1. 显示名 DeepSeek Harness → vex"
collect | while read -r f; do
  grep -q 'DeepSeek Harness' "$f" 2>/dev/null || continue
  sed -i '' -e 's/DeepSeek Harness Desktop/vex/g' -e 's/DeepSeek Harness/vex/g' "$f"
done

step "2. 产物名 deepseek-harness / dsh-latest → vex"
collect | while read -r f; do
  grep -q -e 'deepseek-harness' -e 'dsh-latest' "$f" 2>/dev/null || continue
  sed -i '' -e 's/deepseek-harness/vex/g' -e 's/dsh-latest/vex-latest/g' "$f"
done

step "2b. 发布路径前缀 dsh-desk → vex-desk（自有 COS 路径，与运行时 releasePrefix 一致）"
collect | while read -r f; do
  grep -q 'dsh-desk' "$f" 2>/dev/null || continue
  sed -i '' 's/dsh-desk/vex-desk/g' "$f"
done

step "0b. 还原上游出处"
collect | while read -r f; do
  grep -q '__UPSTREAM_REPO__' "$f" 2>/dev/null || continue
  sed -i '' 's|__UPSTREAM_REPO__|deepseek-ai/deepseek-harness|g' "$f"
done

echo "-- download.deepseek.com 引用（Phase C 手工处理）："
grep -rn 'download\.deepseek\.com' apps/desktop/scripts apps/desktop/src packages 2>/dev/null | grep -v node_modules | wc -l
echo "rebrand-agent done。"
