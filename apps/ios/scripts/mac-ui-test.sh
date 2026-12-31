#!/bin/bash
# Runs the Mac app's UI tests against sandbox daemons, on a Mac, and leaves
# the screenshots in apps/ios/build/shots.
#
# The app gets a storage folder of its own, so a PiOS in use on the same Mac
# keeps its machines and drafts. Hands off the keyboard while it runs.
#
# Arguments go to xcodebuild. The README's screenshots alone:
#   mac-ui-test.sh -only-testing:PiOSMacUITests/ReadmeTests
set -euo pipefail
cd "$(dirname "$0")/.."
root=$(cd ../.. && pwd)
mkdir -p build
rm -rf build/shots build/mac-ui.xcresult

# The daemon starts sessions under home only, so the sandboxes go there.
work=$(mktemp -d "$HOME/.pios-uitest.XXXXXX")

pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true; sleep 1; rm -rf "$work"' EXIT

# start NAME SCENARIO PORT: exports the link the tests pair with.
start() {
  local log="build/sandbox-$1.log" link=""
  (cd "$root" && TMPDIR="$work" PIOS_SANDBOX_PORT=$3 exec node_modules/.bin/tsx packages/sandbox/src/cli.ts --scenario "$2" --no-web) >"$log" 2>&1 &
  pids+=($!)
  for _ in $(seq 60); do
    link=$(sed -n 's/^ *native *//p' "$log")
    [ -n "$link" ] && break
    sleep 1
  done
  [ -n "$link" ] || { cat "$log"; exit 1; }
  # xcodebuild passes TEST_RUNNER_X to the tests as X.
  export "TEST_RUNNER_PIOS_LINK_$1=$link"
}
start FILES files 4326
start CHAT chat 4321
start GIT git-dirty 4322
start MARKDOWN markdown 4323
start LONG long 4324
start QUESTIONS chat 4325
start THINKING long 4327
start PILOT pilot 4328
start PROJECTS pilot 4329
start REPLIES pilot-chat 4330
start SHOWCASE showcase 4331
start VIM chat 4332
start COMPOSING chat 4333
# Its hostile page calls this port, to show that it can't.
start ARTIFACTS artifacts 4334

xcodegen generate
status=0
xcodebuild -project PiOS.xcodeproj -scheme PiOSMac -destination 'platform=macOS' \
  -derivedDataPath build -resultBundlePath build/mac-ui.xcresult \
  -skipPackagePluginValidation -skipMacroValidation "$@" test >build/mac-ui.log 2>&1 || status=$?
grep -E "error:|Test Case|\*\* TEST" build/mac-ui.log || tail -40 build/mac-ui.log
if [ -d build/mac-ui.xcresult ]; then
  xcrun xcresulttool export attachments --path build/mac-ui.xcresult --output-path build/shots || true
  # The files come out as UUIDs, named only in the manifest.
  python3 - <<'PY' || true
import json, os, re
shots = "build/shots"
for test in json.load(open(f"{shots}/manifest.json")):
    for item in test["attachments"]:
        name = item["suggestedHumanReadableName"].split("_")[0]
        path = f"{shots}/{item['exportedFileName']}"
        # What the app was doing when a test found it hung.
        if name == "Spindump": os.replace(path, f"{shots}/spindump-{test['testIdentifier'].split('/')[-1].strip('()')}.txt")
        # XCTest adds recordings and event logs of its own.
        elif re.match(r"\d\d-|failure-|readme-", name): os.replace(path, f"{shots}/{name}.png")
        else: os.remove(path)
PY
fi
exit $status
