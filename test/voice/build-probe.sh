#!/bin/bash
set -euo pipefail
app="${1:?pass an empty output directory}/VoiceProbe.app"
mkdir "$app"
cat >"$app/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.agentdevice.voiceprobe</string>
<key>CFBundleName</key><string>VoiceProbe</string>
<key>CFBundleExecutable</key><string>VoiceProbe</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>MinimumOSVersion</key><string>15.0</string>
<key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array>
<key>NSMicrophoneUsageDescription</key><string>Measure simulator test tones.</string>
<key>UIApplicationSceneManifest</key><dict><key>UISceneConfigurations</key><dict/></dict>
<key>UILaunchScreen</key><dict/></dict></plist>
PLIST
xcrun --sdk iphonesimulator swiftc -parse-as-library -target "$(uname -m)-apple-ios15.0-simulator" \
  "$(dirname "$0")/Probe.swift" -o "$app/VoiceProbe"
codesign --force --sign - "$app"
