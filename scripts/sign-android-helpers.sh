#!/bin/sh
set -eu

# Signs compiled, unsigned Android helper APKs and prints the signing certificate's SHA-256.
# Release jobs run this script from the workflow commit, never from the planned source, and give
# it the keystore through AGENT_DEVICE_ANDROID_KEYSTORE and AGENT_DEVICE_ANDROID_KEYSTORE_PASSWORD.
# With AGENT_DEVICE_ANDROID_HELPER_CERTIFICATE_SHA256 set, a different signing certificate fails.
# AGENT_DEVICE_ANDROID_HELPER_DISPOSABLE_KEY=1 signs with a new one-day key instead (rehearsals).

if [ "$#" -lt 4 ]; then
  echo "Usage: $0 <version> <unsigned-apk-dir> <signed-apk-dir> <helper>..." >&2
  exit 1
fi

VERSION="$1"
UNSIGNED_DIR="$2"
SIGNED_DIR="$3"
shift 3
SCRIPTS="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Android SDK is required}}"
TOOLS="$SDK_ROOT/build-tools/${AGENT_DEVICE_ANDROID_BUILD_TOOLS:?Android build-tools version is required}"
EXPECTED_CERTIFICATE="${AGENT_DEVICE_ANDROID_HELPER_CERTIFICATE_SHA256:-}"

node "$SCRIPTS/release-version.mjs" asset-tag "v$VERSION"
VERSION_CODE="$(printf '%s\n' "${VERSION%%+*}" | awk -F. '{ print $1 * 1000000 + $2 * 1000 + $3 }')"
if [ "$(find "$UNSIGNED_DIR" -mindepth 1 -maxdepth 1 | wc -l)" -ne "$#" ]; then
  echo "Expected exactly $# unsigned Android helper APKs." >&2
  exit 1
fi

for helper in "$@"; do
  case "$helper" in
    snapshot | ime) ;;
    *)
      echo "Unknown Android helper: $helper" >&2
      exit 1
      ;;
  esac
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

umask 077
key_dir="$(mktemp -d)"
trap 'rm -rf "$key_dir"' EXIT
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
