#!/usr/bin/env bash
# Picks the Xcode app for XCODE_INPUT ('26', '26.2', '26.2.1') under XCODE_APPS_DIR (default
# /Applications) and writes `path=<app>/Contents/Developer` to $GITHUB_OUTPUT.
# Order: Xcode_<v>.app, else the highest Xcode_<v>.*.app, else the highest Xcode_<v>_*.app.
set -euo pipefail

input=${XCODE_INPUT:-}
dir=${XCODE_APPS_DIR:-/Applications}

if ! [[ "$input" =~ ^[0-9]+(\.[0-9]+)*$ ]]; then
  echo "::error::xcode must be a version like 26 or 26.2, got '$input'"
  exit 2
fi

pick=""
if [ -d "$dir/Xcode_$input.app" ]; then
  pick="$dir/Xcode_$input.app"
else
  for pattern in "Xcode_$input.*.app" "Xcode_${input}_*.app"; do
    pick=$(cd "$dir" 2>/dev/null && compgen -G "$pattern" | sort -V | tail -n 1 || true)
    if [ -n "$pick" ]; then pick="$dir/$pick"; break; fi
  done
fi

if [ -z "$pick" ]; then
  installed=$(cd "$dir" 2>/dev/null && compgen -G 'Xcode_*.app' | sort -V | tr '\n' ' ' || true)
  echo "::error::no Xcode matching '$input' in $dir. Installed: ${installed:-none}"
  exit 1
fi

echo "Xcode: $pick"
if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "path=$pick/Contents/Developer" >> "$GITHUB_OUTPUT"; fi
