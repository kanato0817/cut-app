#!/usr/bin/env bash
# パネルの配布用 ZIP を作る（downloads/ に置くと、パネルの「アップデート」がそれを取りに来る）
#   1. shared/updater.js を各パネルにコピー
#   2. downloads/SilenceCut.zip と downloads/Telop.zip を作り直す
# 変更を配るときは、各パネルの extension/version.json の version を上げてから実行して push する。
set -euo pipefail
cd "$(dirname "$0")/.."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p downloads

build() { # <フォルダ> <ZIP内の名前>
  local src="$1" name="$2"
  cp shared/updater.js "$src/extension/js/updater.js"
  mkdir -p "$TMP/$name"
  cp -r "$src/install.bat" "$src/uninstall.bat" "$src/README.md" "$src/extension" "$TMP/$name/"
  sed -i '/^!\[パネル\]/d' "$TMP/$name/README.md"
  rm -f "downloads/$name.zip"
  (cd "$TMP" && zip -qr -X "$OLDPWD/downloads/$name.zip" "$name")
  echo "downloads/$name.zip  v$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$src/extension/version.json")"
}

build silence-cut SilenceCut
build telop Telop
