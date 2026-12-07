#!/bin/bash
# Patches /Applications/FarmFlow 4.app with FFmpeg finder + duplicate-join fix.
set -euo pipefail

APP="/Applications/FarmFlow 4.app"
ASAR_SRC="/tmp/ff-asar-patch/app.asar"
ASAR_DST="$APP/Contents/Resources/app.asar"

if [[ ! -d "$APP" ]]; then
  echo "FarmFlow 4.app not found at $APP"
  exit 1
fi

if [[ ! -f "$ASAR_SRC" ]]; then
  echo "Patched asar missing at $ASAR_SRC — rebuild in Cursor first,"
  echo "or install a newer release from GitHub."
  exit 1
fi

echo "Quitting FarmFlow…"
osascript -e 'tell application "FarmFlow" to quit' >/dev/null 2>&1 || true
pkill -x FarmFlow >/dev/null 2>&1 || true
sleep 1

echo "Installing patched app.asar…"
cp "$ASAR_SRC" "$ASAR_DST"
xattr -cr "$APP" || true
/usr/libexec/PlistBuddy -c 'Set :CFBundleShortVersionString 1.0.6' "$APP/Contents/Info.plist" || true
/usr/libexec/PlistBuddy -c 'Set :CFBundleVersion 1.0.6' "$APP/Contents/Info.plist" || true

echo "Opening FarmFlow 4…"
open "$APP"
echo "Done. Join should work even if two shots share the same take."
