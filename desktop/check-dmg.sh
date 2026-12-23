#!/bin/bash
set -euo pipefail
dmg=$1
arch=$2
mount_dir=$(mktemp -d)
hdiutil verify "$dmg" > /dev/null
hdiutil attach -readonly -nobrowse -mountpoint "$mount_dir" "$dmg" > /dev/null
trap 'hdiutil detach "$mount_dir" >/dev/null; rmdir "$mount_dir"' EXIT
app="$mount_dir/ShelfHub Accounts.app"
bin="$app/Contents/MacOS/ShelfHub Accounts"
test -x "$bin"
test -L "$mount_dir/Applications"
lipo "$bin" -verify_arch "$arch"
codesign --verify --deep --strict "$app"
"$bin" --smoke-test
