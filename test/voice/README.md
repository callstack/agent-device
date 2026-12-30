# Simulator microphone test fixture

Run the portable renderer and request protocol checks from the repository root.

```sh
cc -std=gnu11 -Wall -Wextra -Werror test/voice/microphone.c -o /tmp/voice-test
/tmp/voice-test
```

On a Mac with Xcode, `bash test/voice/build-probe.sh "$(mktemp -d)"` builds an
iOS Simulator fixture. The app needs microphone permission. Its audio tap writes
duration in seconds, RMS amplitude and estimated frequency in Hz per buffer to
`tmp/levels.txt` in the app data container. It saves no audio.

The helper uses a private directory per test launch. It creates `ready` during
initialization. Publish a file named `input` by atomic rename. Its first 32 bytes
are a unique lowercase hexadecimal request ID, followed by at most 30 seconds of
48 kHz mono signed 16-bit little-endian samples. After a successful input callback
consumes the last frame, the helper creates a file named after the ID. Remove
both files on completion or cancellation. Use a new ID for every request. The
helper suppresses only the most recently processed ID.

Callback completion alone does not prove the app received the intended signal.
Use the probe to check silence, tone frequency, and duration on a real simulator.

## Live command integration

From the repository root, run `pnpm rebuild:cli` and then
`bash test/voice/run-simulator.sh <booted-iOS-simulator-UDID>` on a Mac with Xcode,
Python 3 and a working audio input. The script installs the probe, grants it
microphone permission and opens a dedicated voice session. It checks initial
silence, one second of 660 Hz audio, synthesized speech activity and trailing
silence. It closes the session and uninstalls its own fixture on exit. It does
not evaluate speech recognition.
