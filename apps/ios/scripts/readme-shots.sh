#!/bin/bash
# Retakes the README's screenshots, in docs/screenshots. Both apps show the
# sandbox scenario "showcase", so everything in them is made up.
#
#   readme-shots.sh iphone          on Linux, in an x86Sim phone made for this
#                                   and deleted after; takes a few minutes
#   readme-shots.sh mac [BRANCH]    from the branch's latest successful `macos`
#                                   run, whose UI tests take them (needs gh)
set -euo pipefail
ios=$(cd "$(dirname "$0")/.." && pwd)
root=$(cd "$ios/../.." && pwd)
out=$root/docs/screenshots
mkdir -p "$out"

mac() {
  local branch=${1:-$(git -C "$root" branch --show-current)} run sha shot
  cd "$root"
  read -r run sha < <(gh run list --workflow macos --branch "$branch" --status success --limit 1 \
    --json databaseId,headSha --jq '.[] | "\(.databaseId) \(.headSha[:7])"') ||
    { echo "no successful macos run on $branch" >&2; exit 1; }
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  gh run download "$run" --name mac-screenshots --dir "$work"
  for shot in "$work"/shots/readme-*.png; do
    [ -e "$shot" ] || { echo "run $run, at $sha, took no README screenshots" >&2; exit 1; }
    cp "$shot" "$out/mac-${shot##*/readme-}"
    echo "mac-${shot##*/readme-}"
  done
  echo "from run $run, at $sha"
}

iphone() {
  phone=readme-shots-$$
  # The daemon starts sessions under home only, so the sandbox goes there.
  work=$(mktemp -d "$HOME/.pios-shots.XXXXXX")
  sandbox=""
  trap cleanup EXIT

  echo "starting a phone and the sandbox"
  x86sim device create --model "iPhone 17 Pro" "$phone" >"$work/phone.log" 2>&1
  x86sim aot --device "$phone" sim start --wait 600 >>"$work/phone.log" 2>&1
  (cd "$root" && TMPDIR="$work" PIOS_SANDBOX_PORT=4340 exec node_modules/.bin/tsx \
    packages/sandbox/src/cli.ts --scenario showcase --no-web) >"$work/sandbox.log" 2>&1 &
  sandbox=$!
  on wait home 300
  # Restarts the home screen, which drops the status bar's overrides.
  on locale --language en-US --locale en_US
  on wait home 60

  echo "building the app"
  x86sim dev run "$ios" --phone "$phone" >"$work/build.log" 2>&1 || { grep -E "error:" "$work/build.log" >&2; exit 1; }
  on terminate dev.pios.app

  local link=""
  for _ in $(seq 60); do
    link=$(sed -n 's/^ *native *//p' "$work/sandbox.log")
    [ -n "$link" ] && break
    sleep 1
  done
  [ -n "$link" ] || { cat "$work/sandbox.log" >&2; exit 1; }

  # The real time, as the list shows when each session was last used.
  on status_bar override --time "$(date +%-I:%M)" --batteryLevel 100 --batteryState discharging \
    --cellularBars 4 --wifiBars 3
  # The app names a machine by its address.
  SIMCTL_CHILD_PIOS_PAIR_LINK=${link/127.0.0.1/localhost} x86sim launch "$phone" dev.pios.app >>"$work/phone.log" 2>&1

  on wait-for "elevation cache" --timeout 60
  on wait-for "Pilot" --timeout 20
  shot sessions
  on tap "offline maps"
  on wait-for "Every path" --timeout 20
  shot chat
  on tap "Back"
  on tap "elevation cache"
  on wait-for "Postgres" --timeout 20
  shot question
  on tap "Back"
  on tap "Pilot"
  on wait-for "Nothing is left for you there" --timeout 60
  shot pilot
}

cleanup() {
  local status=$?
  if [ -n "$sandbox" ]; then
    kill "$sandbox" 2>/dev/null || true
    wait "$sandbox" 2>/dev/null || true
  fi
  x86sim device delete "$phone" --stop >/dev/null 2>&1 || echo "could not delete the phone $phone" >&2
  if [ "$status" = 0 ]; then rm -rf "$work"; else echo "failed; the logs are in $work" >&2; fi
}

on() { x86sim --phone "$phone" "$@" >>"$work/phone.log" 2>&1 || { tail -30 "$work/phone.log" >&2; exit 1; }; }

shot() {
  # Past the end of any animation, and of the scroll bar's fade.
  sleep 3
  on screenshot "$out/iphone-$1.png" 2
  echo "iphone-$1.png"
}

case ${1:-} in
  iphone) iphone ;;
  mac) mac "${2:-}" ;;
  *) sed -n '2,8s/^# \{0,1\}//p' "$0"; exit 2 ;;
esac
