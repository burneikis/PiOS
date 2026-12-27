#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=$(cd ../.. && pwd)
mkdir -p build
xcodegen generate
udid=$(xcrun simctl list devices available -j | python3 -c '
import json,sys
d=json.load(sys.stdin)["devices"]
c=[x for k in sorted(d) if "iOS" in k for x in d[k] if x["name"].startswith("iPhone")]
pro=[x for x in c if x["name"].endswith("Pro")]
print((pro or c)[-1]["udid"])')
(xcrun simctl boot "$udid" || true)
opts=(-project PiOS.xcodeproj -scheme PiOSShots -destination "id=$udid" -derivedDataPath build -skipPackagePluginValidation -skipMacroValidation)
xcodebuild "${opts[@]}" build-for-testing >build/ios-build.log 2>&1 || { tail -40 build/ios-build.log; exit 1; }
xcrun simctl bootstatus "$udid" -b >/dev/null
work=$(mktemp -d "$HOME/.pios-shots.XXXXXX")
(cd "$root" && TMPDIR="$work" PIOS_SANDBOX_PORT=4330 exec node_modules/.bin/tsx packages/sandbox/src/cli.ts --scenario pilot --no-web) >build/sandbox.log 2>&1 &
(cd "$root" && TMPDIR="$work" PIOS_SHOT_STALE=1 PIOS_SANDBOX_PORT=4331 exec node_modules/.bin/tsx packages/sandbox/src/cli.ts --scenario pilot --no-web) >build/sandbox2.log 2>&1 &
stale=""
for _ in $(seq 60); do
  stale=$(sed -n 's/^ *native *//p' build/sandbox2.log); [ -n "$stale" ] && break; sleep 1
done
export TEST_RUNNER_PIOS_LINK_STALE="$stale"
link=""
for _ in $(seq 60); do
  link=$(sed -n 's/^ *native *//p' build/sandbox.log); [ -n "$link" ] && break; sleep 1
done
export TEST_RUNNER_PIOS_LINK="$link"
date +%s >build/video-start.log
xcrun simctl io "$udid" recordVideo --codec h264 --force build/reopen.mp4 >build/video.log 2>&1 &
video=$!
status=0
xcodebuild "${opts[@]}" -resultBundlePath build/shots.xcresult ${ONLY:+-only-testing:PiOSShots/PilotShots/$ONLY} test-without-building >build/ios-ui.log 2>&1 || status=$?
kill -INT $video; wait $video || true
grep -E "error:|Test Case|\*\* TEST" build/ios-ui.log || tail -40 build/ios-ui.log
xcrun xcresulttool export attachments --path build/shots.xcresult --output-path build/shots || true
python3 - <<'PY' || true
import json, os, re
shots = "build/shots"
for test in json.load(open(f"{shots}/manifest.json")):
    for item in test["attachments"]:
        name = item["suggestedHumanReadableName"].split("_")[0]
        path = f"{shots}/{item['exportedFileName']}"
        if re.match(r"\d\d.?-|failure-", name): os.replace(path, f"{shots}/{name}.png")
        else: os.remove(path)
PY
exit $status
