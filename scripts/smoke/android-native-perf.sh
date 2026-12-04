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

wait_for_root_shell() {
  local root_timeout=30
  local deadline=$((SECONDS + root_timeout))
  local remaining uid root_output
  local root_failure_logged=false
  while (( (remaining = deadline - SECONDS) > 0 )); do
    if uid=$(perl -e 'alarm shift; exec @ARGV or die "exec: $!"' "$remaining" adb -s "$serial" wait-for-device shell id -u); then
      if [[ ${uid//$'\r'/} == 0 ]]; then
        return 0
      fi
      if (( (remaining = deadline - SECONDS) > 0 )); then
        if root_output=$(perl -e 'alarm shift; exec @ARGV or die "exec: $!"' "$remaining" adb -s "$serial" root 2>&1); then
          printf '%s\n' "$root_output"
        elif [[ $root_failure_logged == false ]]; then
          printf 'adb root request failed; retrying. %s\n' "$root_output" >&2
          root_failure_logged=true
        fi
      fi
    fi
    sleep 0.25
  done
  echo "Android emulator $serial did not provide a root shell within $root_timeout seconds." >&2
  return 1
}

jq -n --arg sha "$(git rev-parse HEAD)" --arg serial "$serial" \
  --arg model "$(adb -s "$serial" shell getprop ro.product.model | tr -d '\r')" \
  --arg api "$(adb -s "$serial" shell getprop ro.build.version.sdk | tr -d '\r')" \
  --arg app "$app" '{ $sha, $serial, $model, $api, $app }' | tee "$out/target.json"

wait_for_root_shell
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
