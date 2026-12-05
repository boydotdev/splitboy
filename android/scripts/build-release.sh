#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
signing_file="${SPLITBOY_SIGNING_PROPERTIES:-$HOME/.config/splitboy-android/keystore.properties}"

[ -f "$signing_file" ] || {
  echo "Missing signing properties: $signing_file" >&2
  echo "Copy keystore.properties.example outside the repository and keep the same key for upgrades." >&2
  exit 1
}

cd "$root"
./gradlew --no-daemon clean test lintDebug assembleRelease -PreleaseSigningFile="$signing_file"
