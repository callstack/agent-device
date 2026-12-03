#!/bin/sh
set -eu

PLATFORM="${AGENT_DEVICE_XCUITEST_PLATFORM:-}"
PROJECT_PATH="apple/runner/AgentDeviceRunner/AgentDeviceRunner.xcodeproj"
SCHEME="AgentDeviceRunner"

if [ -z "$PLATFORM" ]; then
  echo "AGENT_DEVICE_XCUITEST_PLATFORM is required (ios, macos, tvos, visionos, watchos)" >&2
  exit 1
fi

is_truthy() {
  case "${1:-}" in
    1|true|TRUE|yes|YES|on|ON)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

resolve_default_destination() {
  case "$PLATFORM" in
    ios)
      resolve_simulator_destination 'iOS' 'iPhone' || printf '%s\n' 'generic/platform=iOS Simulator'
      ;;
    macos)
      printf 'platform=macOS,arch=%s\n' "$(uname -m)"
      ;;
    tvos)
      resolve_simulator_destination 'tvOS' 'Apple TV' || printf '%s\n' 'generic/platform=tvOS Simulator'
      ;;
    visionos)
      resolve_simulator_destination 'visionOS' 'Apple Vision' || printf '%s\n' 'generic/platform=visionOS Simulator'
      ;;
    watchos)
      resolve_simulator_destination 'watchOS' 'Apple Watch' || printf '%s\n' 'generic/platform=watchOS Simulator'
      ;;
    *)
      echo "Unsupported AGENT_DEVICE_XCUITEST_PLATFORM: $PLATFORM" >&2
      exit 1
      ;;
  esac
}

resolve_simulator_destination() {
  command -v node >/dev/null 2>&1 || return 1
  node -e '
const { execFileSync } = require("node:child_process");
const platformName = process.argv[1];
const deviceNamePattern = new RegExp(process.argv[2]);
const platformNameLower = platformName.toLowerCase();
try {
  const output = execFileSync("xcrun", ["simctl", "list", "devices", "available", "-j"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 3000,
  });
  const parsed = JSON.parse(output);
  const devices = Object.entries(parsed.devices ?? {})
    .filter(([runtime]) => runtime.toLowerCase().includes(platformNameLower))
    .flatMap(([, runtimeDevices]) => Array.isArray(runtimeDevices) ? runtimeDevices : [])
    .filter(
      (device) =>
        device &&
        device.isAvailable !== false &&
        typeof device.udid === "string" &&
        typeof device.name === "string" &&
        deviceNamePattern.test(device.name),
    );
  const selected = devices.find((device) => device.state === "Booted") ?? devices[0];
  if (!selected) process.exit(1);
  console.log(`platform=${platformName} Simulator,id=${selected.udid}`);
} catch {
  process.exit(1);
}
' "$1" "$2"
}

resolve_default_derived_path() {
  case "$PLATFORM" in
    ios)
      printf '%s\n' "$HOME/.agent-device/apple-runner/derived"
      ;;
    macos)
      printf '%s\n' "$HOME/.agent-device/apple-runner/derived/macos"
      ;;
    tvos)
      printf '%s\n' "$HOME/.agent-device/apple-runner/derived/tvos"
      ;;
    visionos)
      printf '%s\n' "$HOME/.agent-device/apple-runner/derived/visionos"
      ;;
    watchos)
      printf '%s\n' "$HOME/.agent-device/apple-runner/derived/watchos"
      ;;
    *)
      echo "Unsupported AGENT_DEVICE_XCUITEST_PLATFORM: $PLATFORM" >&2
      exit 1
      ;;
  esac
}

DESTINATION="${AGENT_DEVICE_XCUITEST_DESTINATION:-$(resolve_default_destination)}"
# Trimmed like resolveRunnerDerivedOverride, so a blank value means "not set" everywhere.
DERIVED_OVERRIDE="$(printf '%s' "${AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH:-}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
DERIVED_PATH="${DERIVED_OVERRIDE:-$(resolve_default_derived_path)}"

if is_truthy "${AGENT_DEVICE_IOS_CLEAN_DERIVED:-}"; then
  node --experimental-strip-types scripts/clean-xcuitest-derived.mjs "$PLATFORM"
fi

# The compiler recipe and the cache identity come from one owner: this build passes exactly the
# build settings scripts/write-xcuitest-cache-metadata.ts records, so a manifest can never
# certify products compiled under settings the cache key does not name.
BUILD_SETTINGS_FILE="$DERIVED_PATH/Logs/agent-device-build-settings.txt"
mkdir -p "$DERIVED_PATH/Logs"
node --experimental-strip-types scripts/xcuitest-build-settings.ts "$PLATFORM" "$DESTINATION" \
  > "$BUILD_SETTINGS_FILE"

build_for_testing() {
  set --
  while IFS= read -r build_setting; do
    [ -n "$build_setting" ] || continue
    set -- "$@" "$build_setting"
  done < "$BUILD_SETTINGS_FILE"
  node --experimental-strip-types scripts/swift-toolchain-tmpdir.ts xcodebuild build-for-testing \
    -project "$PROJECT_PATH" \
    -scheme "$SCHEME" \
    -destination "$DESTINATION" \
    -derivedDataPath "$DERIVED_PATH" \
    SYMROOT="$DERIVED_PATH/Build/Products" \
    OBJROOT="$DERIVED_PATH/Build/Intermediates.noindex" \
    SHARED_PRECOMPS_DIR="$DERIVED_PATH/Build/Intermediates.noindex/PrecompiledHeaders" \
    "$@"
}

# The isolation scan reads the compiler diagnostics in the build log, and an incremental build
# prints them only for the files it recompiles. The scan's positive control must print on every
# build, so its source is always stale.
REUSED_DERIVED_DATA=0
if [ -d "$DERIVED_PATH/Build/Intermediates.noindex" ]; then
  REUSED_DERIVED_DATA=1
fi
touch apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerIsolationCanary.swift
mkdir -p "$DERIVED_PATH/Logs"
BUILD_LOG="$DERIVED_PATH/Logs/agent-device-build-for-testing.log"
BUILD_STATUS_FILE="$DERIVED_PATH/Logs/agent-device-build-for-testing.status"
# The build log keeps the full transcript. The console gets only diagnostics and results: CI
# reads a background step's output at about 100 lines per second, and the roughly 1,800-line
# transcript left `pnpm gate` more output than it could flush before its exit deadline.
BUILD_CONSOLE_PATTERN='(^|: )((fatal )?error|warning): |^ld: |^\*\* .* \*\*$|^The following build commands failed:|^	|^\([0-9]+ failures?\)$'
{
  BUILD_STATUS=0
  build_for_testing 2>&1 || BUILD_STATUS=$?
  printf '%s\n' "$BUILD_STATUS" > "$BUILD_STATUS_FILE"
} | tee "$BUILD_LOG" | { grep --line-buffered -E "$BUILD_CONSOLE_PATTERN" || true; }
BUILD_STATUS="$(cat "$BUILD_STATUS_FILE")"
if [ "$BUILD_STATUS" -ne 0 ]; then
  # Lanes that do not upload the log still get the failure context.
  echo "xcodebuild exited with status $BUILD_STATUS. Last 50 lines of $BUILD_LOG:" >&2
  tail -n 50 "$BUILD_LOG" >&2
  exit "$BUILD_STATUS"
fi
echo "Full xcodebuild log: $BUILD_LOG"
if [ "$REUSED_DERIVED_DATA" = 1 ]; then
  echo "Isolation scan covers only the files this build recompiled: it reused DerivedData at $DERIVED_PATH. Run pnpm build:xcuitest:$PLATFORM:clean to scan every file." >&2
fi
if ! node --experimental-strip-types scripts/runner-isolation-diagnostics.ts "$BUILD_LOG"; then
  # Unchanged files print no diagnostics on the next incremental build, so a rerun would pass.
  rm -rf "$DERIVED_PATH/Build/Intermediates.noindex"
  exit 1
fi

if ! is_truthy "${AGENT_DEVICE_XCUITEST_SKIP_ICON_PATCH:-}"; then
  node --experimental-strip-types scripts/patch-xcuitest-runner-icon.ts "$DERIVED_PATH"
fi
node --experimental-strip-types scripts/write-xcuitest-cache-metadata.ts "$PLATFORM" "$DERIVED_PATH" "$DESTINATION" "$BUILD_LOG"
