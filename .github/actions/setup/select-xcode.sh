#!/usr/bin/env bash
# Picks the Xcode app for XCODE_INPUT ('26', '26.2', '26.2.1') under XCODE_APPS_DIR (default
# /Applications) and writes `path=<app>/Contents/Developer` to $GITHUB_OUTPUT.
# Order: Xcode_<v>.app, else the highest stable Xcode_<v>.*.app or Xcode_<v>_*.app, else the highest beta.
set -euo pipefail

input=${XCODE_INPUT:-}
dir=${XCODE_APPS_DIR:-/Applications}

if ! [[ "$input" =~ ^[0-9]+(\.[0-9]+)*$ ]]; then
  echo "::error::xcode must be a version like 26 or 26.2, got '$input'"
  exit 2
fi

# Candidates are Xcode_<v>.*.app and Xcode_<v>_*.app. Stable releases win over names containing beta
# or release candidate, which are taken only when nothing else matches. Highest by `sort -V`.
candidates=$( (cd "$dir" 2>/dev/null && { compgen -G "Xcode_$input.*.app" || true; compgen -G "Xcode_${input}_*.app" || true; }) | sort -u -V)
pick=""
if [ -d "$dir/Xcode_$input.app" ]; then
  pick="$dir/Xcode_$input.app"
elif [ -n "$candidates" ]; then
  best=$(printf '%s\n' "$candidates" | { grep -v -i -E 'beta|release_candidate' || true; } | tail -n 1)
  [ -n "$best" ] || best=$(printf '%s\n' "$candidates" | tail -n 1)
  pick="$dir/$best"
fi

if [ -z "$pick" ]; then
  installed=$(cd "$dir" 2>/dev/null && compgen -G 'Xcode_*.app' | sort -V | tr '\n' ' ' || true)
  echo "::error::no Xcode matching '$input' in $dir. Installed: ${installed:-none}"
  exit 1
fi

echo "Xcode: $pick"
if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "path=$pick/Contents/Developer" >> "$GITHUB_OUTPUT"; fi
