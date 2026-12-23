#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export PATH
if ! command -v node >/dev/null 2>&1; then
  echo '请安装 Node.js 22.19 或更高版本后再打开。'
  exit 1
fi
if CODE=$(node bin/shelfhub-accounts.mjs pair 2>/dev/null); then
  echo "本机服务正在运行，新的单次配对码（5 分钟有效）  $CODE"
  exit 0
fi
exec node bin/shelfhub-accounts.mjs serve
