#!/bin/bash
# tests/shot.sh <scenario> <out.png> [port]  — headless screenshot of a web/selftest.js scenario
# Needs a running server:  ./spicescope -f --no-browser --port 8799
# Browser: $CHROME, else chromium / google-chrome, else the ungoogled-chromium flatpak.
sc=$1; out=$(realpath "$2"); port=${3:-8799}
data=$(realpath "$(dirname "$0")/../testdata")
if [ -n "$CHROME" ]; then CH=($CHROME)
elif command -v chromium >/dev/null; then CH=(chromium)
elif command -v google-chrome >/dev/null; then CH=(google-chrome)
else CH=(flatpak run io.github.ungoogled_software.ungoogled_chromium); fi
prof=$(mktemp -d /tmp/spicescope-chrome-XXXX)
"${CH[@]}" --headless --disable-gpu --no-first-run \
  --user-data-dir="$prof" --window-size=1500,950 --virtual-time-budget=8000 \
  --screenshot="$prof/shot.png" "http://127.0.0.1:$port/?selftest=$sc&data=$data" 2>&1 | grep -v -E "dbus|Fontconfig|sandbox|^$" | tail -3
mv "$prof/shot.png" "$out" && rm -rf "$prof"   # (sandboxed browsers may only write under /tmp)
