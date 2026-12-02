#!/usr/bin/env bash
# Minify the add-on's JavaScript: upload/js/uss/accelerator/<name>.js -> <name>.min.js
#
#   tools/minify-js.sh            (needs Node.js; runs the pinned terser through npx)
#
# Pages load the .min.js files (<xf:js src="..." min="1">); XenForo serves the
# readable .js instead only when the fullJs development setting is on.  Each
# .min.js starts with a header naming the terser version, the source's sha256
# and the minified body's sha256 (first 16 hex each); tools/build-xf-addon.sh
# checks both, so a release never ships a stale or hand-edited .min.js.
# Options: ES2020 output, two compress passes, local names mangled (top-level
# and XF.* globals are kept), comments dropped.  Same sources + same terser
# version = byte-identical output.
set -Eeuo pipefail
export LC_ALL=C
TERSER_VERSION=5.51.2
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
JS=$ROOT/upload/js/uss/accelerator
command -v npx >/dev/null 2>&1 || { echo "minify-js: needs Node.js (npx)" >&2; exit 1; }
if command -v sha256sum >/dev/null 2>&1; then sha() { tr -d '\r' < "$1" | sha256sum | cut -c1-16; }
else sha() { tr -d '\r' < "$1" | shasum -a 256 | cut -c1-16; }; fi
for src in "$JS"/*.js; do
  case $src in *.min.js) continue ;; esac
  name=$(basename "$src" .js)
  dir=$(mktemp -d); body=$dir/body.js; tmp=$dir/$name.min.js
  npx --yes "terser@$TERSER_VERSION" "$src" --ecma 2020 -c passes=2 -m --comments false > "$body"
  printf '/*! USS Accelerator %s.js | terser %s | source sha256:%s | body sha256:%s */\n' \
    "$name" "$TERSER_VERSION" "$(sha "$src")" "$(sha "$body")" > "$tmp"
  cat "$body" >> "$tmp"
  node --check "$tmp"
  chmod 0644 "$tmp"
  mv "$tmp" "$JS/$name.min.js"
  rm -rf "$dir"
  printf '%-14s %7d -> %7d bytes\n' "$name.js" "$(wc -c < "$src")" "$(wc -c < "$JS/$name.min.js")"
done
