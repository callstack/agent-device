#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
udid=${1:?Pass the UDID of a booted iOS Simulator}
[[ "$udid" =~ ^[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}$ ]] || exit 2
bundle=dev.agentdevice.voiceprobe
if xcrun simctl get_app_container "$udid" "$bundle" app >/dev/null 2>&1; then
  echo "Refusing to replace an existing VoiceProbe installation." >&2
  exit 1
fi
tmp=$(mktemp -d)
cli=(node bin/agent-device.mjs)
session="voice-probe-$$"
installed=false
opened=false
cleanup() {
  status=$?
  trap - EXIT
  if $opened; then "${cli[@]}" close --session "$session" || status=1; fi
  if $installed; then xcrun simctl uninstall "$udid" "$bundle" || status=1; fi
  rm -rf "$tmp"
  exit "$status"
}
trap cleanup EXIT
bash test/voice/build-probe.sh "$tmp"
xcrun simctl install "$udid" "$tmp/VoiceProbe.app"
installed=true
xcrun simctl privacy "$udid" grant microphone "$bundle"
levels="$(xcrun simctl get_app_container "$udid" "$bundle" data)/tmp/levels.txt"
python3 test/voice/signal-check.py generate "$tmp/tone.wav"
opened=true
"${cli[@]}" open "$bundle" --session "$session" --udid "$udid" --platform ios --voice
for i in {1..100}; do
  if [[ -s "$levels" ]] && [[ $(wc -l < "$levels") -ge 6 ]]; then break; fi
  sleep 0.1
done
python3 test/voice/signal-check.py silence "$levels"
"${cli[@]}" inject-audio "$tmp/tone.wav" --session "$session"
sleep 0.7
python3 test/voice/signal-check.py tone "$levels"
start=$(wc -l < "$levels")
"${cli[@]}" speak "Testing the simulator microphone" --session "$session"
sleep 0.7
python3 test/voice/signal-check.py speech "$levels" "$start"
