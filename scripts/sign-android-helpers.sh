#!/bin/sh
set -eu

# Signs compiled, unsigned Android helper APKs and prints the signing certificate's SHA-256.
# The input is the compiler job's artifact ZIP, still packed. The compiler controls its entries, so
# this script writes only the exact expected APK names, as regular files, into a fresh directory.
# Release jobs run this script from the workflow commit, never from the planned source, and give
# it the keystore through AGENT_DEVICE_ANDROID_KEYSTORE and AGENT_DEVICE_ANDROID_KEYSTORE_PASSWORD.
# A keystore must sign with the release certificate below, unless
# AGENT_DEVICE_ANDROID_HELPER_CERTIFICATE_SHA256 names another one (local tests).
# AGENT_DEVICE_ANDROID_HELPER_DISPOSABLE_KEY=1 signs with a new one-day key instead (rehearsals).

if [ "$#" -lt 4 ]; then
  echo "Usage: $0 <version> <unsigned-artifact-zip> <signed-apk-dir> <helper>..." >&2
  exit 1
fi

VERSION="$1"
ARTIFACT_ZIP="$2"
SIGNED_DIR="$3"
shift 3
SCRIPTS="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Android SDK is required}}"
TOOLS="$SDK_ROOT/build-tools/${AGENT_DEVICE_ANDROID_BUILD_TOOLS:?Android build-tools version is required}"
EXPECTED_CERTIFICATE="${AGENT_DEVICE_ANDROID_HELPER_CERTIFICATE_SHA256:-}"

node "$SCRIPTS/release-version.mjs" asset-tag "v$VERSION"
VERSION_CODE="$(printf '%s\n' "${VERSION%%+*}" | awk -F. '{ print $1 * 1000000 + $2 * 1000 + $3 }')"
for helper in "$@"; do
  case "$helper" in
    snapshot | ime) ;;
    *)
      echo "Unknown Android helper: $helper" >&2
      exit 1
      ;;
  esac
done

umask 077
work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT
UNSIGNED_DIR="$work_dir/unsigned"
mkdir "$UNSIGNED_DIR"
expected=""
for helper in "$@"; do
  expected="$expected agent-device-android-$helper-helper-$VERSION.apk"
done
# shellcheck disable=SC2086 # Each expected name is one word: the version passed asset-tag.
python3 -I - "$ARTIFACT_ZIP" "$UNSIGNED_DIR" $expected <<'PY'
import os
import stat
import sys
import zipfile

archive, output, *names = sys.argv[1:]
with zipfile.ZipFile(archive) as packed:
    entries = packed.infolist()
    if sorted(entry.filename for entry in entries) != sorted(names):
        sys.exit("The unsigned helper artifact must hold exactly the expected APKs.")
    for entry in entries:
        mode = entry.external_attr >> 16
        if entry.is_dir() or (mode and not stat.S_ISREG(mode)) or entry.file_size > 1024 * 1024:
            sys.exit(f"Unexpected unsigned helper artifact entry: {entry.filename}")
        data = packed.read(entry)
        descriptor = os.open(os.path.join(output, entry.filename), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as target:
            target.write(data)
PY

for helper in "$@"; do
  apk="$UNSIGNED_DIR/agent-device-android-$helper-helper-$VERSION.apk"
  node "$SCRIPTS/check-unsigned-android-helper.mjs" "$apk" >&2
  "$TOOLS/zipalign" -c 4 "$apk"
  badging="$("$TOOLS/aapt2" dump badging "$apk")"
  identity="$(printf '%s\n' "$badging" | sed -n '/^package: /p')"
  case "$identity" in
    "package: name='com.callstack.agentdevice.${helper}helper' versionCode='$VERSION_CODE' versionName='$VERSION' "*) ;;
    *)
      echo "Unsigned Android helper identity mismatch: $helper" >&2
      exit 1
      ;;
  esac
done

key_dir="$work_dir/key"
mkdir "$key_dir"
if [ "${AGENT_DEVICE_ANDROID_HELPER_DISPOSABLE_KEY:-}" = "1" ]; then
  if [ -n "${AGENT_DEVICE_ANDROID_KEYSTORE:-}" ] || [ -n "$EXPECTED_CERTIFICATE" ]; then
    echo "A disposable signing key cannot be combined with a keystore or a certificate pin." >&2
    exit 1
  fi
  KEYSTORE="$key_dir/disposable.p12"
  AGENT_DEVICE_ANDROID_KEYSTORE_PASSWORD=disposable
  keytool -genkeypair -keystore "$KEYSTORE" -storepass "$AGENT_DEVICE_ANDROID_KEYSTORE_PASSWORD" \
    -keypass "$AGENT_DEVICE_ANDROID_KEYSTORE_PASSWORD" -alias helper -keyalg RSA -keysize 2048 \
    -validity 1 -dname 'CN=agent-device signing rehearsal' >&2
else
  KEYSTORE="${AGENT_DEVICE_ANDROID_KEYSTORE:?AGENT_DEVICE_ANDROID_KEYSTORE is required}"
  EXPECTED_CERTIFICATE="${EXPECTED_CERTIFICATE:-734335265cd3d3231160896dc7675977c6a96db43a25ab09e9f225051d2639e1}"
  : "${AGENT_DEVICE_ANDROID_KEYSTORE_PASSWORD:?AGENT_DEVICE_ANDROID_KEYSTORE_PASSWORD is required}"
fi
export AGENT_DEVICE_ANDROID_KEYSTORE_PASSWORD

mkdir -p "$SIGNED_DIR"
fingerprint=""
for helper in "$@"; do
  name="agent-device-android-$helper-helper-$VERSION.apk"
  "$TOOLS/apksigner" sign --ks "$KEYSTORE" --ks-pass env:AGENT_DEVICE_ANDROID_KEYSTORE_PASSWORD \
    --out "$SIGNED_DIR/$name" "$UNSIGNED_DIR/$name"
  if ! result="$("$TOOLS/apksigner" verify --min-sdk-version 23 --verbose --print-certs "$SIGNED_DIR/$name")"; then
    echo "Signed Android helper verification failed: $helper" >&2
    exit 1
  fi
  certs="$(printf '%s\n' "$result" | awk '/^Signer #[0-9]+ certificate SHA-256 digest: / { print $NF }')"
  if [ "$(printf '%s\n' "$certs" | wc -l)" -ne 1 ] || [ -z "$certs" ]; then
    echo "Signed Android helper must have exactly one signer: $helper" >&2
    exit 1
  fi
  [ -n "$fingerprint" ] || fingerprint="$certs"
  if [ "$certs" != "$fingerprint" ] ||
    { [ -n "$EXPECTED_CERTIFICATE" ] && [ "$certs" != "$EXPECTED_CERTIFICATE" ]; }; then
    echo "Signed Android helper certificate mismatch: $helper" >&2
    exit 1
  fi
  if ! printf '%s\n' "$result" | grep -Fx 'Verified using v1 scheme (JAR signing): true' >&2; then
    echo "Signed Android helper is missing a verified v1 signature: $helper" >&2
    exit 1
  fi
  if ! printf '%s\n' "$result" | grep -Fx 'Verified using v2 scheme (APK Signature Scheme v2): true' >&2; then
    echo "Signed Android helper is missing a verified v2 signature: $helper" >&2
    exit 1
  fi
  "$TOOLS/zipalign" -c 4 "$SIGNED_DIR/$name"
done
printf '%s\n' "$fingerprint"
