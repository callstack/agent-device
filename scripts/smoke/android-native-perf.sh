#!/usr/bin/env bash
set -euo pipefail

serial=$1
apk=$2
app=$3
out="$PWD/test/artifacts/android-native-perf"
mkdir -p "$out"

cli() {
  node bin/agent-device.mjs "$@" --session smoke-native-perf --platform android --serial "$serial" --json
}

jq -n --arg sha "$(git rev-parse HEAD)" --arg serial "$serial" \
  --arg model "$(adb -s "$serial" shell getprop ro.product.model | tr -d '\r')" \
  --arg api "$(adb -s "$serial" shell getprop ro.build.version.sdk | tr -d '\r')" \
  --arg app "$app" '{ $sha, $serial, $model, $api, $app }' | tee "$out/target.json"

adb -s "$serial" root
adb -s "$serial" wait-for-device
test "$(adb -s "$serial" shell id -u | tr -d '\r')" = 0
adb -s "$serial" install -r "$apk"
cli open "$app"
trap 'cli close' EXIT
cli perf trace start --kind perfetto --out "$out/app.perfetto-trace" | tee "$out/trace-start.json"
cli scroll down 0.5
cli perf trace stop --kind perfetto | tee "$out/trace-stop.json"
jq -e '.data | .state == "stopped" and (.sizeBytes | numbers) > 0' "$out/trace-stop.json"
test -s "$out/app.perfetto-trace"

cli perf cpu profile start --kind simpleperf --out "$out/cpu.perf.data" | tee "$out/profile-start.json"
cli scroll up 0.5
cli perf cpu profile stop --kind simpleperf | tee "$out/profile-stop.json"
jq -e '.data.state == "stopped"' "$out/profile-stop.json"
test -s "$out/cpu.perf.data"
cli perf cpu profile report --kind simpleperf --out "$out/report.json" | tee "$out/profile-report.json"
jq -e '.data.entryCount | numbers > 0' "$out/profile-report.json"
jq -e '.entries | length > 0' "$out/report.json"
