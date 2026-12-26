#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=$(cd ../.. && pwd)
mkdir -p build
work=$(mktemp -d "$HOME/.pios-shots.XXXXXX")
(cd "$root" && TMPDIR="$work" PIOS_SANDBOX_PORT=4330 exec node_modules/.bin/tsx packages/sandbox/src/cli.ts --scenario pilot --no-web) >build/sandbox.log 2>&1 &
link=""
for _ in $(seq 60); do
  link=$(sed -n 's/^ *native *//p' build/sandbox.log); [ -n "$link" ] && break; sleep 1
done
export TEST_RUNNER_PIOS_LINK="$link"
xcodegen generate
xcrun simctl list devices available | tee build/devices.log
udid=$(xcrun simctl list devices available -j | python3 -c '
import json,sys
d=json.load(sys.stdin)["devices"]
c=[x for k in sorted(d) if "iOS" in k for x in d[k] if x["name"].startswith("iPhone")]
pro=[x for x in c if x["name"].endswith("Pro")]
print((pro or c)[-1]["udid"])')
status=0
xcodebuild -project PiOS.xcodeproj -scheme PiOSShots -destination "id=$udid" \
  -derivedDataPath build -resultBundlePath build/shots.xcresult \
  -skipPackagePluginValidation -skipMacroValidation test >build/ios-ui.log 2>&1 || status=$?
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
