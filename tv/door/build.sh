#!/usr/bin/env bash
# Package and sign Sofa Door (the front door tile) with the `hideki` profile; `install` also installs it on the TV.
# It is opened by the root helper /opt/tvr/tile.sh, not by the user (see index.html).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SDK="${TIZEN_SDK:-$HOME/tizen-studio}"; TV="${TV_ADDRESS:-192.168.42.54:26101}"
export PATH="$SDK/tools/ide/bin:$SDK/tools:$PATH"
rm -rf "$HERE/out"; mkdir -p "$HERE/out"
tizen package -t wgt -s "${TIZEN_PROFILE:-hideki}" -o "$HERE/out" -- "$HERE/app"
rm -f "$HERE"/app/author-signature.xml "$HERE"/app/signature1.xml "$HERE"/app/.manifest.tmp
mv "$HERE/out/Sofa Door.wgt" "$HERE/out/SofaDoor.wgt"
if [ "${1:-}" = install ]; then sdb connect "$TV" >/dev/null; tizen install -n "$HERE/out/SofaDoor.wgt" -s "$TV"; fi
