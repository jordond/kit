#!/usr/bin/env bash
# Resolves the tool versions for the kit setup action and writes them to $GITHUB_OUTPUT.
# Inputs come in as BUN_INPUT, JAVA_INPUT, RUBY_INPUT and MISE_INPUT; the repo is the current directory.
#
# bun, first match wins:
#   input     the `bun-version` input
#   mise      `mise: true` and mise.toml pins bun: mise-action installs it and setup-bun is skipped,
#             so CI runs the bun that `mise install` gives a developer
#   manifest  `packageManager` (bun@x) or `devEngines.packageManager` in package.json, else .kit/package.json
#   default   $DEFAULT_BUN, with a warning: nothing in the repo says which bun it expects
set -euo pipefail

DEFAULT_BUN=1.3.14

# The bun spec in a mise.toml: `bun = "1.4.5"`, `{ version = "1.4.5" }` or a list (the first entry) under
# [tools], or `version` under [tools.bun]. Prints nothing when the file does not pin bun.
mise_bun() {
  awk '
    /^[[:space:]]*\[/ {
      section = $0
      gsub(/[[:space:]]|#.*$/, "", section)
      next
    }
    (section == "[tools]" && /^[[:space:]]*"?bun"?[[:space:]]*=/) ||
    (section == "[tools.bun]" && /^[[:space:]]*version[[:space:]]*=/) {
      sub(/^[^=]*=/, "")
      if (match($0, /["\047][^"\047]+["\047]/)) print substr($0, RSTART + 1, RLENGTH - 2)
      exit
    }' "$1"
}

bun=$BUN_INPUT
source=input
if [ -z "$bun" ] && [ "$MISE_INPUT" = true ]; then
  for file in mise.toml .mise.toml; do
    [ -f "$file" ] || continue
    bun=$(mise_bun "$file")
    source=mise
    [ -z "$bun" ] || break
  done
fi
manifest=package.json
[ -f "$manifest" ] || manifest=.kit/package.json
if [ -z "$bun" ] && [ -f "$manifest" ]; then
  bun=$(jq -r '
    (.packageManager // "" | select(startswith("bun@")) | sub("^bun@"; "") | sub("\\+.*$"; ""))
    // ([.devEngines.packageManager] | flatten | map(select(.name == "bun")) | .[0].version // empty)
    // empty' "$manifest")
  source=manifest
fi
if [ -z "$bun" ]; then
  bun=$DEFAULT_BUN
  source=default
  echo "::warning::No bun version is pinned for this repo; using $DEFAULT_BUN. Pin one: bun in mise.toml (with mise: true), packageManager in package.json, or the bun-version input."
fi
echo "bun: $bun ($source)"
{
  echo "bun=$bun"
  echo "bun-source=$source"
} >> "$GITHUB_OUTPUT"

case $JAVA_INPUT in
  false|'') ;;
  true) echo "java=21" >> "$GITHUB_OUTPUT" ;;
  *) echo "java=$JAVA_INPUT" >> "$GITHUB_OUTPUT" ;;
esac
case $RUBY_INPUT in
  false|'') ;;
  true) echo "ruby=3.4" >> "$GITHUB_OUTPUT" ;;
  *) echo "ruby=$RUBY_INPUT" >> "$GITHUB_OUTPUT" ;;
esac
