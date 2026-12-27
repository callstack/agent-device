#!/bin/bash
# Compiles apple/simulator-input into OUT with every warning as an error. DEFINES adds clang -D options.
set -euo pipefail
root="$(cd "$(dirname "$0")/../../../.." && pwd)/apple/simulator-input"
xcrun --sdk iphonesimulator clang -arch "$(uname -m)" -mios-simulator-version-min=15.0 -O2 -fobjc-arc -Wall -Wextra -Werror \
  -framework Foundation -framework CoreGraphics "-Wl,-sectcreate,__TEXT,__entitlements,$root/Entitlements.plist" \
  ${DEFINES:-} "$root/SimulatorInput.m" -o "${OUT:?}"
