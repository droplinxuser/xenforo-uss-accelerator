#!/usr/bin/env bash
# Build the installable USS Accelerator archive with XenForo's own release
# builder, as in https://docs.xenforo.com/devs/lets-build-an-add-on#building-the-add-on
#
#   tools/build-xf-addon.sh --check
#       pre-flight only (any machine, bash 3.2): minified JS matches its source
#       and the terser pin, and the SPA frame matches its PAGE_CONTAINER pin
#
#   XF_DEV_ROOT=/path/to/xenforo [XF_AS=www-data] \
#   [XF_TEMPLATES_XML=$XF_DEV_ROOT/src/addons/XF/_data/templates.xml] tools/build-xf-addon.sh
#       -> dist/USS-Accelerator-<version_string>.zip
#
# XF_DEV_ROOT is a XenForo 2.3 install with $config['development']['enabled']
# = true (a throwaway one: the add-on is installed or upgraded in it).  The
# script copies upload/src/addons/USS/Accelerator and upload/js/uss/accelerator
# into it, installs / upgrades / rebuilds the add-on from _data, then runs
#
#   php cmd.php xf-addon:build-release USS/Accelerator
#
# which exports _data from the database, copies build.json additional_files
# (js/uss/accelerator), writes hashes.json and saves
# src/addons/USS/Accelerator/_releases/USS-Accelerator-<version>.zip.  The
# exported _data is copied back into the repo (XenForo's canonical order) and
# the zip into dist/.  XF_AS runs php (and owns the copied files) as that user.
# XF_TEMPLATES_XML defaults to the dev install's own XF templates.xml.
set -Eeuo pipefail
export LC_ALL=C
export COPYFILE_DISABLE=1

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
ADDON_DIR=$ROOT
UPLOAD=$ADDON_DIR/upload
ADDON_ID=USS/Accelerator
ADDON_REL=src/addons/USS/Accelerator
JS_REL=js/uss/accelerator
DIST=${DIST:-$ROOT/dist}
CHECK_ONLY=0
case ${1:-} in --check) CHECK_ONLY=1 ;; '') ;; *) echo "usage: $0 [--check]" >&2; exit 2 ;; esac

die() { echo "build-xf-addon: $*" >&2; exit 1; }

for d in "$UPLOAD/$ADDON_REL" "$UPLOAD/$JS_REL"; do
  [[ -d $d ]] || die "missing $d"
done
[[ -f $UPLOAD/$ADDON_REL/addon.json ]] || die "missing addon.json"
[[ -f $UPLOAD/$ADDON_REL/build.json ]] || die "missing build.json"
[[ -d $UPLOAD/$ADDON_REL/_data ]] || die "missing _data"

VERSION=$(sed -n 's/^[[:space:]]*"version_string"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
  "$UPLOAD/$ADDON_REL/addon.json" | head -n 1)
[[ $VERSION =~ ^[0-9A-Za-z.\ -]+$ ]] || die "cannot read version_string from addon.json"
VERSION_ID=$(sed -n 's/^[[:space:]]*"version_id"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' \
  "$UPLOAD/$ADDON_REL/addon.json" | head -n 1)
[[ $VERSION_ID =~ ^[0-9]+$ ]] || die "cannot read version_id from addon.json"
ZIP_NAME="USS-Accelerator-${VERSION// /-}.zip"

if [[ $CHECK_ONLY = 0 ]]; then
  [[ -n ${XF_DEV_ROOT:-} ]] || die "set XF_DEV_ROOT to a development-mode XenForo install (or pass --check)"
  [[ -f $XF_DEV_ROOT/cmd.php && -f $XF_DEV_ROOT/src/config.php ]] || die "$XF_DEV_ROOT is not a XenForo install"
  : "${XF_TEMPLATES_XML:=$XF_DEV_ROOT/src/addons/XF/_data/templates.xml}"
fi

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
# the header "terser <ver> | source sha256:<16 hex> | body sha256:<16 hex>"; a
# stale, missing or hand-edited .min.js fails the build: the source hash covers
# the whole source, the body hash every line after the header.
TERSER_PIN=$(sed -n 's/^TERSER_VERSION=//p' "$ROOT/tools/minify-js.sh")
for src in "$UPLOAD/$JS_REL"/*.js; do
  case $src in *.min.js) continue ;; esac
  min=${src%.js}.min.js
  [[ -f $min ]] || die "missing ${min#$ROOT/}: run tools/minify-js.sh"
  head1=$(head -n 1 "$min")
  want=$(sha256 "$src" | cut -c1-16)
  got=$(printf '%s' "$head1" | sed -n 's/.*source sha256:\([0-9a-f]*\).*/\1/p')
  [[ $got == "$want" ]] || die "${min#$ROOT/} is stale (source changed): run tools/minify-js.sh"
  body_want=$(printf '%s' "$head1" | sed -n 's/.*body sha256:\([0-9a-f]*\).*/\1/p')
  body_got=$(tail -n +2 "$min" | sha256_stdin | cut -c1-16)
  [[ -n $body_want && $body_got == "$body_want" ]] || die "${min#$ROOT/} body does not match its header (edited by hand?): run tools/minify-js.sh"
  ver=$(printf '%s' "$head1" | sed -n 's/.*| terser \([0-9.]*\) |.*/\1/p')
  [[ $ver == "$TERSER_PIN" ]] || die "${min#$ROOT/} was built with terser '${ver:-?}', tools/minify-js.sh pins $TERSER_PIN"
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


if [[ $CHECK_ONLY = 1 ]]; then
  echo "build-xf-addon: pre-flight ok ($ADDON_ID $VERSION, $VERSION_ID)"
  exit 0
fi

# --- XenForo release builder --------------------------------------------------
# stdin from /dev/null: a confirmation prompt (xf-addon:rebuild asks one) reads end-of-input and the
# command goes on instead of waiting forever on a terminal or an ssh channel
xf() {
  if [[ -n ${XF_AS:-} ]]; then
    (cd "$XF_DEV_ROOT" && runuser -u "$XF_AS" -- php cmd.php "$@" < /dev/null)
  else
    (cd "$XF_DEV_ROOT" && php cmd.php "$@" < /dev/null)
  fi
}
xf_owned() { [[ -z ${XF_AS:-} ]] || chown -R "$XF_AS:" "$@"; }

grep -Eq "\['development'\]\['enabled'\][[:space:]]*=[[:space:]]*true" "$XF_DEV_ROOT/src/config.php" \
  || die "$XF_DEV_ROOT/src/config.php must set \$config['development']['enabled'] = true"

DEV_ADDON=$XF_DEV_ROOT/$ADDON_REL
DEV_JS=$XF_DEV_ROOT/$JS_REL
mkdir -p "$DEV_ADDON" "$DEV_JS"
# mirror the repo copy; keep the builder's own _releases / _build / _output
find "$DEV_ADDON" -mindepth 1 -maxdepth 1 ! -name _releases ! -name _build ! -name _output -exec rm -rf {} +
find "$DEV_JS" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
cp -R "$UPLOAD/$ADDON_REL/." "$DEV_ADDON/"
cp -R "$UPLOAD/$JS_REL/." "$DEV_JS/"
find "$DEV_ADDON" "$DEV_JS" -name '.*' ! -path '*/_releases/*' -exec rm -rf {} +
xf_owned "$DEV_ADDON" "$DEV_JS"

INSTALLED=$(xf xf-addon:list 2>/dev/null | awk -v id="$ADDON_ID" '$1 == id { print $0 }' || true)
if [[ -z $INSTALLED ]]; then
  echo "build-xf-addon: xf-addon:install $ADDON_ID"
  xf xf-addon:install "$ADDON_ID" --force
else
  echo "build-xf-addon: xf-addon:upgrade $ADDON_ID (falls back to xf-addon:rebuild at the same version)"
  xf xf-addon:upgrade "$ADDON_ID" --force || xf xf-addon:rebuild "$ADDON_ID" --force
fi

rm -f "$DEV_ADDON/_releases/$ZIP_NAME"
echo "build-xf-addon: xf-addon:build-release $ADDON_ID"
xf xf-addon:build-release "$ADDON_ID"
[[ -f $DEV_ADDON/_releases/$ZIP_NAME ]] || die "the release builder wrote no _releases/$ZIP_NAME"

# the builder exported _data from the database: keep that canonical copy
rm -rf "$UPLOAD/$ADDON_REL/_data"
cp -R "$DEV_ADDON/_data" "$UPLOAD/$ADDON_REL/_data"
mkdir -p "$DIST"
cp "$DEV_ADDON/_releases/$ZIP_NAME" "$DIST/$ZIP_NAME"
# same sources, same bytes: sorted entries, one mtime (SOURCE_DATE_EPOCH or from version_id), fixed modes
php "$ROOT/tools/normalize-zip.php" "$DIST/$ZIP_NAME" "$VERSION_ID"
if [[ -n ${SUDO_UID:-} ]]; then
  chown -R "$SUDO_UID:${SUDO_GID:-$SUDO_UID}" "$UPLOAD/$ADDON_REL/_data" "$DIST"
fi

if command -v unzip >/dev/null 2>&1; then
  LISTING=$(unzip -l "$DIST/$ZIP_NAME")
  for f in "$ADDON_REL/addon.json" "$ADDON_REL/hashes.json" "$JS_REL/spa.min.js" "$JS_REL/realtime.min.js" "$JS_REL/messenger.min.js" "$JS_REL/shoutbox.min.js"; do
    [[ $LISTING == *"upload/$f"* ]] || die "zip has no upload/$f"
  done
fi
echo "build-xf-addon: $DIST/$ZIP_NAME ($(wc -c < "$DIST/$ZIP_NAME" | tr -d ' ') bytes, sha256 $(sha256_stdin < "$DIST/$ZIP_NAME"))"
