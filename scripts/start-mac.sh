#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
root="$PWD"; out="$root/.build/mac"; mkdir -p "$out"
swiftc -parse-as-library mac/KeyTool.swift -o "$out/keytool"
swiftc -parse-as-library mac/Companion.swift -o "$out/PaneFerryMac"
app="$out/PaneFerryMac.app/Contents"
mkdir -p "$app/MacOS"
cp "$out/PaneFerryMac" "$app/MacOS/PaneFerryMac"
cat > "$app/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>app.paneferry.companion</string>
<key>CFBundleName</key><string>格渡 PaneFerry</string>
<key>CFBundleExecutable</key><string>PaneFerryMac</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
codesign --force --sign - "$out/PaneFerryMac.app"
if [[ "${1:-}" == "--build-only" ]]; then exit 0; fi
if [[ "${1:-}" == "--panel" ]]; then export PANEFERRY_ROOT="$root"; exec "$app/MacOS/PaneFerryMac"; fi
: "${1:?Usage: scripts/start-mac.sh absolute-path-to-host.json}"
cfg="$1"
export PANEFERRY_KEYTOOL="$out/keytool" PANEFERRY_ROOT="$root"
PANEFERRY_STATE=$(node -e 'const os=require("os"),p=require("path"),fs=require("fs");console.log(JSON.parse(fs.readFileSync(process.argv[1])).state??p.join(os.homedir(),"Library","Application Support","PaneFerry"))' "$cfg")
export PANEFERRY_STATE
node host/main.mjs "$cfg" & host=$!
trap 'kill "$host" 2>/dev/null || true' EXIT
"$app/MacOS/PaneFerryMac"

