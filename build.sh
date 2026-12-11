#!/bin/sh
# Builds "Slack Backlinks.app" into build/. Pass --install to copy it to /Applications.
set -eu
cd "$(dirname "$0")"

APP="build/Slack Backlinks.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

swiftc -O -swift-version 5 app/main.swift -o "$APP/Contents/MacOS/SlackBacklinks" \
  -framework AppKit -framework ServiceManagement

cp -R injector page "$APP/Contents/Resources/"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Slack Backlinks</string>
  <key>CFBundleDisplayName</key><string>Slack Backlinks</string>
  <key>CFBundleIdentifier</key><string>local.slack-backlinks</string>
  <key>CFBundleExecutable</key><string>SlackBacklinks</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
PLIST

codesign --force --deep --sign - "$APP"
echo "built $APP"

if [ "${1:-}" = "--install" ]; then
  pkill -x SlackBacklinks 2>/dev/null && sleep 2 || true
  rm -rf "/Applications/Slack Backlinks.app"
  cp -R "$APP" /Applications/
  echo "installed /Applications/Slack Backlinks.app"
fi
