#!/bin/sh
set -eu

if [ "$#" -ne 3 ]; then
  echo "Usage: $0 <version> <unsigned-apk-dir> <signed-apk-dir>" >&2
  exit 1
fi

VERSION="$1"
UNSIGNED_DIR="$2"
SIGNED_DIR="$3"
SCRIPTS="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Android SDK is required}}"
TOOLS="$SDK_ROOT/build-tools/${AGENT_DEVICE_ANDROID_BUILD_TOOLS:?Android build-tools version is required}"

node "$SCRIPTS/release-version.mjs" asset-tag "v$VERSION"
VERSION_CODE="$(printf '%s\n' "${VERSION%%+*}" | awk -F. '{ print $1 * 1000000 + $2 * 1000 + $3 }')"
if [ "$(find "$UNSIGNED_DIR" -mindepth 1 -maxdepth 1 | wc -l)" -ne 2 ]; then
  echo "Expected exactly two unsigned Android helper APKs." >&2
  exit 1
fi

for helper in snapshot ime; do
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
key="$key_dir/rehearsal.p12"
keytool -genkeypair -keystore "$key" -storepass rehearsal -keypass rehearsal \
  -alias helper -keyalg RSA -keysize 2048 -validity 1 -dname 'CN=agent-device signing rehearsal' >&2
fingerprint="$(keytool -exportcert -keystore "$key" -storepass rehearsal -alias helper |
  shasum -a 256 | awk '{ print $1 }')"
mkdir -p "$SIGNED_DIR"
for helper in snapshot ime; do
  name="agent-device-android-$helper-helper-$VERSION.apk"
  "$TOOLS/apksigner" sign --ks "$key" --ks-pass pass:rehearsal \
    --out "$SIGNED_DIR/$name" "$UNSIGNED_DIR/$name"
  if ! result="$("$TOOLS/apksigner" verify --min-sdk-version 23 --verbose --print-certs "$SIGNED_DIR/$name")"; then
    echo "Signed Android helper verification failed: $helper" >&2
    exit 1
  fi
  cert="$(printf '%s\n' "$result" | awk '/^Signer #[0-9]+ certificate SHA-256 digest: / { print $NF }')"
  if [ "$cert" != "$fingerprint" ]; then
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
