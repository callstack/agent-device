#!/bin/bash
# Builds the private fixture app into OUT. It has its own bundle id and talks to 127.0.0.1:48747 only.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
app="${OUT:?}/NativeGestureFixture.app"
mkdir -p "$app"
sed -e 's/@BUNDLE_ID@/dev.agentdevice.native-gesture-fixture/' -e 's/EmbeddedHidFixture/NativeGestureFixture/' \
  -e 's/HID fixture/Native gesture/' -e 's/>16.0</>18.0</' -e 's/FixtureScene/NativeGestureFixture.EffectsScene/' \
  "$here/fixture/Info.plist" > "$app/Info.plist"
plutil -replace NSAppTransportSecurity -json '{"NSAllowsLocalNetworking":true}' "$app/Info.plist"
xcrun --sdk iphonesimulator swiftc -O -swift-version 5 -parse-as-library -module-name NativeGestureFixture \
  -target "$(uname -m)-apple-ios18.0-simulator" "$here/fixture/Fixture.swift" -o "$app/NativeGestureFixture"
codesign --force -s - "$app"
