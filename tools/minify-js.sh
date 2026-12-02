#!/usr/bin/env bash
# Minify the add-on's JavaScript: upload/js/uss/accelerator/<name>.js -> <name>.min.js
#
#   tools/minify-js.sh            (needs Node.js; uses terser 5 through npx)
#
# Pages load the .min.js files (<xf:js src="..." min="1">); XenForo serves the
# readable .js instead only when the fullJs development setting is on.  Each
# .min.js starts with a header naming the source's sha256 (first 16 hex), which
# tools/build-xf-addon.sh checks, so a release never ships a stale .min.js.
# Options: ES2020 output, two compress passes, local names mangled (top-level
# and XF.* globals are kept), comments dropped.
set -Eeuo pipefail
export LC_ALL=C
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
JS=$ROOT/upload/js/uss/accelerator
command -v npx >/dev/null 2>&1 || { echo "minify-js: needs Node.js (npx)" >&2; exit 1; }
if command -v sha256sum >/dev/null 2>&1; then sha() { tr -d '\r' < "$1" | sha256sum | cut -c1-16; }
else sha() { tr -d '\r' < "$1" | shasum -a 256 | cut -c1-16; }; fi
for src in "$JS"/*.js; do
  case $src in *.min.js) continue ;; esac
  name=$(basename "$src" .js)
  tmp=$(mktemp)
  {
    printf '/*! USS Accelerator %s.js | minified from source sha256:%s */\n' "$name" "$(sha "$src")"
    npx --yes terser@5 "$src" --ecma 2020 -c passes=2 -m --comments false
  } > "$tmp"
  node --check "$tmp"
  mv "$tmp" "$JS/$name.min.js"
  printf '%-14s %7d -> %7d bytes\n' "$name.js" "$(wc -c < "$src")" "$(wc -c < "$JS/$name.min.js")"
done
