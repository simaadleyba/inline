#!/bin/zsh
# Builds Inline.app and the disk images you put on a GitHub Release.
#
#   bin/build-app.sh                 both Macs: dist/Inline-AppleSilicon.dmg + dist/Inline-Intel.dmg
#   bin/build-app.sh --arch arm64    just Apple Silicon (or --arch x64 for Intel)
#   bin/build-app.sh --dev           your own Mac: installs /Applications/Inline.app that runs
#                                    this folder's server.js with this folder's data
#
# Packaged apps carry their own Node (official build, checksum-pinned below) and a copy of
# the app files. Nothing personal goes in: config.json, data/, notes/ and library/ are never
# copied. Needs Xcode Command Line Tools (swiftc, codesign, hdiutil) and Node + npm.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Official Node.js LTS. To update: pick a version from https://nodejs.org/dist/ and copy the
# two darwin .tar.gz lines from its SHASUMS256.txt.
NODE_VERSION="24.22.3"
typeset -A NODE_SHA256
NODE_SHA256[arm64]="ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd"
NODE_SHA256[x64]="977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7"

# The only files that ship. Everything else in the repo stays out.
APP_FILES=(server.js zotero.js notion.js lookup.js cite.js settings.js setup.js anthropic.js update.js package.json package-lock.json)
APP_DIRS=(public assets)

BUNDLE_ID="app.inline.Inline"
MIN_MACOS="13.5"
BUILD="$ROOT/.build"
CACHE="$BUILD/cache"
DIST="$ROOT/dist"

ARCH="all"
DEV=0
while (( $# )); do
  case "$1" in
    --arch) ARCH="${2:-}"; shift 2 ;;
    --arch=*) ARCH="${1#*=}"; shift ;;
    --dev) DEV=1; shift ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
case "$ARCH" in arm64|x64|all) ;; *) echo "--arch must be arm64, x64 or all" >&2; exit 2 ;; esac

step() { print -P "%F{blue}==>%f $*"; }
die() { print -P "%F{red}error:%f $*" >&2; exit 1; }

for tool in swiftc codesign hdiutil iconutil sips ditto; do
  command -v $tool >/dev/null || die "$tool not found (install Xcode Command Line Tools: xcode-select --install)"
done

VERSION="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json | head -1)"
[[ -n "$VERSION" ]] || die "couldn't read version from package.json"
BUILD_NUMBER="$(date +%Y%m%d%H%M)"

host_arch() { [[ "$(uname -m)" == "arm64" ]] && echo arm64 || echo x64; }
swift_target() { [[ "$1" == "arm64" ]] && echo "arm64-apple-macos$MIN_MACOS" || echo "x86_64-apple-macos$MIN_MACOS"; }
dmg_name() { [[ "$1" == "arm64" ]] && echo "Inline-AppleSilicon.dmg" || echo "Inline-Intel.dmg"; }

# ------------------------------------------------------------------ pieces

icon() {
  local icns="$BUILD/Inline.icns"
  [[ -f "$icns" && "$icns" -nt assets/icon.png ]] && return
  step "Icon"
  local set="$BUILD/Inline.iconset"
  rm -rf "$set"; mkdir -p "$set"
  for s in 16 32 128 256 512; do
    sips -z $s $s assets/icon.png --out "$set/icon_${s}x${s}.png" >/dev/null
    sips -z $((s*2)) $((s*2)) assets/icon.png --out "$set/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$set" -o "$icns"
  rm -rf "$set"
}

fetch_node() { # arch -> prints path of extracted node binary
  local arch=$1
  local name="node-v$NODE_VERSION-darwin-$arch"
  local tgz="$CACHE/$name.tar.gz"
  local out="$CACHE/$name"
  mkdir -p "$CACHE"
  if [[ ! -f "$tgz" ]] || [[ "$(shasum -a 256 "$tgz" | cut -d' ' -f1)" != "${NODE_SHA256[$arch]}" ]]; then
    step "Downloading Node $NODE_VERSION ($arch)" >&2
    curl -fsSL --retry 3 -o "$tgz.part" "https://nodejs.org/dist/v$NODE_VERSION/$name.tar.gz" >&2
    mv "$tgz.part" "$tgz"
  fi
  local sum="$(shasum -a 256 "$tgz" | cut -d' ' -f1)"
  if [[ "$sum" != "${NODE_SHA256[$arch]}" ]]; then
    rm -f "$tgz"
    die "checksum mismatch for $name.tar.gz (got $sum)"
  fi
  if [[ ! -x "$out/node" || "$out/node" -ot "$tgz" ]]; then
    rm -rf "$out"; mkdir -p "$out"
    tar -xzf "$tgz" -C "$out" --strip-components 2 "$name/bin/node"
    tar -xzf "$tgz" -C "$out" --strip-components 1 "$name/LICENSE"
  fi
  echo "$out"
}

stage_app() {
  local stage="$BUILD/stage/app"
  step "Staging app files"
  rm -rf "$BUILD/stage"; mkdir -p "$stage"
  for f in $APP_FILES; do
    [[ -f "$f" ]] || die "missing $f"
    cp "$f" "$stage/"
  done
  for d in $APP_DIRS; do
    ditto --norsrc --noextattr "$d" "$stage/$d"
  done
  find "$stage" -name .DS_Store -delete
  step "Installing production dependencies"
  (cd "$stage" && npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund --loglevel=error)
  # Trim what the server never serves or loads: source maps, type declarations, TS sources,
  # the minified copies of pdf.js. Its legacy build stays: older macOS needs it.
  find "$stage/node_modules" \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -type f -delete
  find "$stage/node_modules/pdfjs-dist" -name '*.min.mjs' -type f -delete
  rm -rf "$stage/node_modules/pdfjs-dist/legacy/web/images" "$stage/node_modules/pdfjs-dist/types" \
         "$stage/node_modules/@anthropic-ai/sdk/src" "$stage/node_modules/katex/src" "$stage/node_modules/katex/contrib"
  local native="$(find "$stage/node_modules" \( -name '*.node' -o -name '*.dylib' \) | head -1)"
  [[ -z "$native" ]] || die "native module found ($native); the app expects pure-JS dependencies"
  # Never ship personal files, even if someone adds them to the lists above.
  for bad in config.json data notes library secrets.json settings.json; do
    [[ ! -e "$stage/$bad" ]] || die "$bad must not be in the app"
  done
}

compile() { # arch
  local arch=$1
  step "Compiling Inline ($arch)"
  mkdir -p "$BUILD/$arch"
  swiftc -O -whole-module-optimization -target "$(swift_target $arch)" \
    -framework Cocoa -framework WebKit -framework UniformTypeIdentifiers \
    -o "$BUILD/$arch/Inline" mac/main.swift
}

assemble() { # arch dev(0|1) -> prints app path
  local arch=$1 dev=$2
  local app="$BUILD/$arch/Inline.app"
  step "Assembling $app" >&2
  rm -rf "$app"
  mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
  cp "$BUILD/$arch/Inline" "$app/Contents/MacOS/Inline"
  sed -e "s/__VERSION__/$VERSION/" -e "s/__BUILD__/$BUILD_NUMBER/" mac/Info.plist > "$app/Contents/Info.plist"
  # Only dev builds honor the ServerDir/HomeDir overrides in macOS defaults.
  if (( dev )); then plutil -insert InlineDevBuild -bool YES "$app/Contents/Info.plist"; fi
  plutil -lint -s "$app/Contents/Info.plist"
  printf 'APPL????' > "$app/Contents/PkgInfo"
  cp "$BUILD/Inline.icns" "$app/Contents/Resources/Inline.icns"
  if (( ! dev )); then
    local nodedir
    nodedir="$(fetch_node $arch)"
    mkdir -p "$app/Contents/Helpers"
    cp "$nodedir/node" "$app/Contents/Helpers/node"
    chmod 755 "$app/Contents/Helpers/node"
    cp "$nodedir/LICENSE" "$app/Contents/Resources/node-LICENSE.txt"
    ditto "$BUILD/stage/app" "$app/Contents/Resources/app"
  fi
  xattr -cr "$app"
  # Ad-hoc signature, inside out (no --deep): first the bundled node, then the app.
  if (( ! dev )); then
    codesign --force --sign - --identifier org.nodejs.node "$app/Contents/Helpers/node"
  fi
  codesign --force --sign - --identifier "$BUNDLE_ID" "$app"
  codesign --verify --strict -vvv "$app" >&2
  codesign --verify --deep --strict "$app" >&2
  echo "$app"
}

make_dmg() { # arch app
  local arch=$1 app=$2
  local dmg="$DIST/$(dmg_name $arch)"
  local src="$BUILD/dmg-$arch"
  step "Creating $dmg"
  rm -rf "$src"; mkdir -p "$src" "$DIST"
  ditto "$app" "$src/Inline.app"
  ln -s /Applications "$src/Applications"
  rm -f "$dmg"
  hdiutil create -quiet -volname "Inline" -srcfolder "$src" -fs HFS+ -format UDZO -imagekey zlib-level=9 -ov "$dmg"
  hdiutil verify -quiet "$dmg"
  rm -rf "$src"
  print "   $(du -h "$dmg" | cut -f1)  $dmg"
}

# ------------------------------------------------------------------ main

mkdir -p "$BUILD"
icon

if (( DEV )); then
  arch=$(host_arch)
  compile $arch
  app=$(assemble $arch 1)
  DEST="/Applications/Inline.app"
  LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
  step "Installing $DEST (dev mode: runs $ROOT/server.js)"
  osascript -e "quit app id \"$BUNDLE_ID\"" >/dev/null 2>&1 || true
  if [[ -d "$DEST" ]]; then
    # The old AppleScript launcher also claims inline://, so unregister it before replacing.
    $LSREGISTER -u "$DEST" >/dev/null 2>&1 || true
    rm -rf "$DEST"
  fi
  ditto "$app" "$DEST"
  defaults write "$BUNDLE_ID" ServerDir "$ROOT"
  defaults write "$BUNDLE_ID" HomeDir "$ROOT"
  $LSREGISTER -f "$DEST"
  step "Done. Open Inline from Applications or the Dock."
  print "   A release DMG ignores these dev settings. To clear them: defaults delete $BUNDLE_ID ServerDir; defaults delete $BUNDLE_ID HomeDir"
  exit 0
fi

stage_app
archs=(arm64 x64)
[[ "$ARCH" == "all" ]] || archs=($ARCH)
for arch in $archs; do
  compile $arch
  app=$(assemble $arch 0)
  make_dmg $arch "$app"
done
step "Done."
