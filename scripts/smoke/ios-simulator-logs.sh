#!/usr/bin/env bash
set -euo pipefail

udid=$1
app=com.apple.Preferences
out="$PWD/test/artifacts/ios-simulator-logs"
mkdir -p "$out"

cli() {
  node bin/agent-device.mjs "$@" --session smoke-simulator-logs --platform ios --udid "$udid" --json
}

runtime=$(xcrun simctl list devices -j | jq -er --arg udid "$udid"   '.devices | to_entries[] | select(any(.value[]; .udid == $udid)) | .key')
bundle=$(xcrun simctl get_app_container "$udid" "$app" app)
executable=$(plutil -extract CFBundleExecutable raw -o - "$bundle/Info.plist")
jq -n --arg sha "$(git rev-parse HEAD)" --arg udid "$udid" \
  --arg os "$runtime" \
  --arg app "$app" '{ $sha, $udid, $os, $app }' | tee "$out/target.json"

cli open "$app"
trap 'cli close' EXIT
cli logs start | tee "$out/start.json"
jq -e '.data.started == true' "$out/start.json"
log_path=$(jq -er '.data.path' "$out/start.json")
offset=$(wc -c < "$log_path")
xcrun simctl launch --terminate-running-process "$udid" "$app"
for ((attempt=0; attempt<30; attempt++)); do
  tail -c "+$((offset + 1))" "$log_path" > "$out/captured.log"
  if grep -Fq "$executable[" "$out/captured.log"; then break; fi
  sleep 1
done
cli logs stop | tee "$out/stop.json"
jq -e '.data.stopped == true' "$out/stop.json"
cli logs path | tee "$out/after-stop.json"
jq -e '.data.active == false' "$out/after-stop.json"
grep -Fm1 "$executable[" "$out/captured.log"
