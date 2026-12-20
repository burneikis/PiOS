#!/usr/bin/env bash
# Downloads the official libghostty-vt XCFramework, verifies it against the
# published SHA256SUMS, and unpacks it. ghostty-vt-sys reads its headers (bindgen)
# and the Xcode build links its static libs. Idempotent.
set -euo pipefail
VER=1.1.0
BASE=https://release.files.ghostty.org/libghostty-vt/$VER
DEST=${GHOSTTY_VT_APPLE_DIR:-$HOME/.local/opt/ghostty-vt-apple}
ZIP=ghostty-vt-$VER.xcframework.zip
if [ -f "$DEST/ghostty-vt.xcframework/Info.plist" ]; then echo "$DEST/ghostty-vt.xcframework"; exit 0; fi
mkdir -p "$DEST"; cd "$DEST"
curl -fsSLO "$BASE/$ZIP"
want=$(curl -fsSL "$BASE/SHA256SUMS" | awk -v z="$ZIP" '$2==z {print $1}')
have=$( (sha256sum "$ZIP" 2>/dev/null || shasum -a 256 "$ZIP") | awk '{print $1}')
[ -n "$want" ] && [ "$want" = "$have" ] || { echo "checksum mismatch for $ZIP" >&2; rm -f "$ZIP"; exit 1; }
unzip -qo "$ZIP"
echo "$DEST/ghostty-vt.xcframework"
