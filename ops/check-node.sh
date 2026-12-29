#!/bin/sh
set -eu

# Check before npm ci replaces dependencies or the sandbox starts decoding.
version=$(node --version 2>/dev/null) || version='未找到可用的 node'
if ! printf '%s\n' "$version" | awk -F '[.]' '
  /^v22\.[0-9]+\.[0-9]+$/ && $2 >= 22 { ok = 1 }
  END { exit !ok }
'; then
  echo "检测到 ${version}。需要 Node 22 LTS（>=22.22.0 <23）。请在仓库根目录按 .nvmrc 切换版本（nvm install && nvm use）。" >&2
  exit 1
fi
