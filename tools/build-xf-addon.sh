#!/usr/bin/env bash
# Build the installable XenForo add-on archive for USS Accelerator.
#
#   [XF_TEMPLATES_XML=/path/to/xf/src/addons/XF/_data/templates.xml] tools/build-xf-addon.sh
#   -> dist/xenforo_addon_USS-Accelerator-<version_string>.zip
#
# The archive has the layout XenForo's own release builder produces and that
# tests/bench-php-matrix/install-addons.sh and the ACP "Install/upgrade from
# archive" page expect:
#
#   upload/src/addons/USS/Accelerator/...   (PHP, _data, addon.json, hashes.json)
#   upload/js/uss/accelerator/...           (spa, realtime, messenger: .js + .min.js)
#
# hashes.json is generated exactly like XF\Service\AddOn\HashGeneratorService
# (XenForo 2.3.14): every file under upload/ except dot files and hashes.json,
# keyed by its path relative to upload/, value = sha256 of the file contents
# with every "\r" removed (XF\Util\Hash::hashTextFile), keys sorted, encoded
# as PHP json_encode(JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT) without a
# trailing newline.  XenForo uses it for the add-on file health check.
#
# Not shipped: DESIGN.md, README.md, centrifugo/, dist/, the directories the
# XF release builder skips (_build _files _no_upload _output _releases _stubs
# .git .svn) and dot files.  Bash 3.2 compatible (macOS /bin/bash).
set -Eeuo pipefail
export LC_ALL=C
export COPYFILE_DISABLE=1

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
ADDON_DIR=$ROOT
UPLOAD=$ADDON_DIR/upload
ADDON_REL=src/addons/USS/Accelerator
JS_REL=js/uss/accelerator
DIST=${DIST:-$ROOT/dist}

die() { echo "build-xf-addon: $*" >&2; exit 1; }

for d in "$UPLOAD/$ADDON_REL" "$UPLOAD/$JS_REL"; do
  [[ -d $d ]] || die "missing $d"
done
[[ -f $UPLOAD/$ADDON_REL/addon.json ]] || die "missing addon.json"
[[ -d $UPLOAD/$ADDON_REL/_data ]] || die "missing _data (merge the XML parts first)"
command -v zip >/dev/null 2>&1 || die "zip not found"

VERSION=$(sed -n 's/^[[:space:]]*"version_string"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
  "$UPLOAD/$ADDON_REL/addon.json" | head -n 1)
[[ $VERSION =~ ^[0-9A-Za-z.\ -]+$ ]] || die "cannot read version_string from addon.json"
VERSION=${VERSION// /-}
VERSION_ID=$(sed -n 's/^[[:space:]]*"version_id"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' \
  "$UPLOAD/$ADDON_REL/addon.json" | head -n 1)
[[ $VERSION_ID =~ ^[0-9]+$ ]] || die "cannot read version_id from addon.json"
OUT=$DIST/xenforo_addon_USS-Accelerator-$VERSION.zip

if command -v sha256sum >/dev/null 2>&1; then
  sha256() { tr -d '\r' < "$1" | sha256sum | cut -d ' ' -f 1; }
elif command -v shasum >/dev/null 2>&1; then
  sha256() { tr -d '\r' < "$1" | shasum -a 256 | cut -d ' ' -f 1; }
else
  die "need sha256sum or shasum"
fi
sha256_stdin() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d ' ' -f 1; }

# --- minified JS must match its source ---------------------------------------
# Pages load <name>.min.js (<xf:js ... min="1">; XF loads <name>.js only with
# the fullJs development setting).  tools/minify-js.sh writes each .min.js with
# the header "minified from source sha256:<first 16 hex of the source>"; a
# stale or missing .min.js fails the build so the two never drift apart.
for src in "$UPLOAD/$JS_REL"/*.js; do
  case $src in *.min.js) continue ;; esac
  min=${src%.js}.min.js
  [[ -f $min ]] || die "missing ${min#$ROOT/}: run tools/minify-js.sh"
  want=$(sha256 "$src" | cut -c1-16)
  got=$(head -n 1 "$min" | sed -n 's/.*minified from source sha256:\([0-9a-f]*\).*/\1/p')
  [[ $got == "$want" ]] || die "${min#$ROOT/} is stale (source changed): run tools/minify-js.sh"
done

# --- PAGE_CONTAINER drift check (DESIGN.md B3.13) ---------------------------
# The SPA frame template uss_acc_spa_frame is a copy of PAGE_CONTAINER's
# .p-body-inner region (container_breadcrumb_top_above ad .. the
# container_breadcrumb_bottom_below ad).  Its first xf:comment line pins the
# sha256 of that upstream region:
#   uss-acc-page-container-region-sha256: <hex> (XenForo 2.3.14)
# Normalisation (both sides): drop CR, trim each line, drop empty lines, join
# with LF plus a final LF, sha256.
#
# Check 1 (always): the frame's own region, with the ussAcc-ad contentcheck
#   wrappers unwrapped back to the bare <xf:ad> and PAGE_CONTAINER::breadcrumbs
#   turned back into breadcrumbs, must hash to the pinned value.
# Check 2 (XF_TEMPLATES_XML=<XF master src/addons/XF/_data/templates.xml>):
#   the upstream PAGE_CONTAINER region must hash to the pinned value too, so a
#   XenForo release that changes the region fails the build until the frame
#   is re-copied and the pin updated.  Unset: skipped with a warning.
FRAME_XML=$UPLOAD/$ADDON_REL/_data/templates.xml
[[ -f $FRAME_XML ]] || die "missing $FRAME_XML"

normalise_region() { tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' | grep -v '^$' || true; }

PINNED=$(sed -n 's/.*uss-acc-page-container-region-sha256:[[:space:]]*\([0-9a-f]\{64\}\).*/\1/p' "$FRAME_XML" | head -n 1)
[[ $PINNED =~ ^[0-9a-f]{64}$ ]] || die "uss_acc_spa_frame: no uss-acc-page-container-region-sha256 pin"

frame_region() {
  awk '/<template type="public" title="uss_acc_spa_frame"/{t=1}
       t&&!r&&index($0,"data-uss-ad=\"container_breadcrumb_top_above\""){r=1}
       r{print}
       r&&index($0,"data-uss-ad=\"container_breadcrumb_bottom_below\""){exit}' "$FRAME_XML" \
    | normalise_region \
    | sed -e 's#<xf:if contentcheck="true"><div class="ussAcc-ad" data-uss-ad="[a-z_]*"><xf:contentcheck>\(<xf:ad position="[a-z_]*" />\)</xf:contentcheck></div></xf:if>#\1#' \
          -e 's#PAGE_CONTAINER::breadcrumbs#breadcrumbs#g'
}
upstream_region() {
  awk '/<template type="public" title="PAGE_CONTAINER"/{t=1}
       t&&!r&&index($0,"<xf:ad position=\"container_breadcrumb_top_above\" />"){r=1}
       r{print}
       r&&index($0,"<xf:ad position=\"container_breadcrumb_bottom_below\" />"){exit}' "$1" \
    | normalise_region
}

FRAME_LINES=$(frame_region | wc -l | tr -d ' ')
[[ $FRAME_LINES -gt 0 ]] || die "uss_acc_spa_frame: frame region (data-uss-ad top_above .. bottom_below) not found"
FRAME_SUM=$(frame_region | sha256_stdin)
[[ $FRAME_SUM == "$PINNED" ]] || die "uss_acc_spa_frame region ($FRAME_LINES lines, sha256 $FRAME_SUM) does not match its pinned PAGE_CONTAINER hash $PINNED"

if [[ -n ${XF_TEMPLATES_XML:-} ]]; then
  [[ -f $XF_TEMPLATES_XML ]] || die "XF_TEMPLATES_XML not found: $XF_TEMPLATES_XML"
  UP_LINES=$(upstream_region "$XF_TEMPLATES_XML" | wc -l | tr -d ' ')
  [[ $UP_LINES -gt 0 ]] || die "PAGE_CONTAINER region not found in $XF_TEMPLATES_XML"
  UP_SUM=$(upstream_region "$XF_TEMPLATES_XML" | sha256_stdin)
  if [[ $UP_SUM != "$PINNED" ]]; then
    echo "build-xf-addon: PAGE_CONTAINER drift: upstream region ($UP_LINES lines) sha256 $UP_SUM, pinned $PINNED" >&2
    echo "build-xf-addon: re-copy the region into uss_acc_spa_frame and update the pin (DESIGN.md B3.13); diff:" >&2
    diff <(upstream_region "$XF_TEMPLATES_XML") <(frame_region) >&2 || true
    exit 1
  fi
  echo "PAGE_CONTAINER drift check: ok ($UP_LINES lines, $PINNED)"
else
  echo "build-xf-addon: warning: XF_TEMPLATES_XML unset, upstream PAGE_CONTAINER drift check skipped (frame self-check ok)" >&2
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/xf-addon-build.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
STAGE=$WORK/upload
mkdir -p "$STAGE"

# Copy the two shipped trees.  tar keeps modes and paths; COPYFILE_DISABLE
# stops macOS tar from adding AppleDouble ._ files.
(
  cd "$UPLOAD"
  tar -cf - \
    --exclude '.*' \
    --exclude '_build' --exclude '_files' --exclude '_no_upload' \
    --exclude '_output' --exclude '_releases' --exclude '_stubs' \
    --exclude 'DESIGN.md' --exclude 'README.md' --exclude 'dist' \
    --exclude 'hashes.json' \
    "$ADDON_REL" "$JS_REL"
) | (cd "$STAGE" && tar -xf -)
# XenForo's ReleaseBuilderService skips the add-on root build.json (only there).
rm -f "$STAGE/$ADDON_REL/build.json"

# File list relative to upload/, sorted case-insensitively.  XenForo sorts
# with ksort(SORT_NATURAL | SORT_FLAG_CASE); for names without digit runs that
# is the same order as a case-folded byte sort.  The health check reads the
# file as a map, so the order never changes what XenForo verifies.
LIST=$WORK/files.txt
(cd "$STAGE" && find . -type f ! -name '.*' ! -name 'hashes.json' | sed 's|^\./||' | sort -f) > "$LIST"
[[ -s $LIST ]] || die "nothing to package"

while IFS= read -r f; do
  case $f in
    *[!A-Za-z0-9._/@+-]*) die "unsupported character in file name: $f" ;;
  esac
done < "$LIST"

HASHES=$STAGE/$ADDON_REL/hashes.json
{
  printf '{'
  sep=''
  while IFS= read -r f; do
    printf '%s\n    "%s": "%s"' "$sep" "$f" "$(sha256 "$STAGE/$f")"
    sep=','
  done < "$LIST"
  printf '\n}'
} > "$HASHES"

# Stable timestamps and order: the same sources give the same archive.  The timestamp is derived from
# version_id (2020-01-01 UTC + version_id minutes), so it differs between releases: unzip and cp -a keep
# it, and PHP's opcache (validate_timestamps) only recompiles a file whose mtime changed.  A fixed stamp
# left the previous release's classes running after an upgrade.
STAMP_EPOCH=$((1577836800 + VERSION_ID * 60))
STAMP=$(date -u -r "$STAMP_EPOCH" +%Y%m%d%H%M.%S 2>/dev/null || date -u -d "@$STAMP_EPOCH" +%Y%m%d%H%M.%S) \
  || die "cannot format the archive timestamp"
find "$STAGE" -exec env TZ=UTC touch -t "$STAMP" {} +

mkdir -p "$DIST"
rm -f "$OUT"
{ cat "$LIST"; echo "$ADDON_REL/hashes.json"; } | sed 's|^|upload/|' | sort -f > "$WORK/zip.txt"
(cd "$WORK" && zip -X -q "$OUT" -@ < "$WORK/zip.txt")

echo "$OUT"
echo "$(wc -l < "$WORK/zip.txt" | tr -d ' ') files, $(wc -c < "$OUT" | tr -d ' ') bytes"
