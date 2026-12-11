#!/usr/bin/env bash
# launch-check-alert.sh: one alert per new failure state of the nightly launch
# check (TCS-111). .github/workflows/launch-check.yml runs it after every
# scheduled run, red or green.
#
#   bash scripts/launch-check-alert.sh <check-output-file> <state-file>
#
# The failure state is the sorted `FAIL ` lines of the check output with every
# digit run replaced by N, so "npm 7536 of 11160" and "npm 7540 of 11170" are
# the same state, and a new check or a new ecosystem in a FAIL line is a new one.
#   no FAIL line          the state file is emptied, nothing is sent: `alert: none (no FAIL lines)`
#   same state as before  nothing is sent: `alert: skipped (same FAIL lines as the previous run)`
#   new state             one POST of a fleet_alert beat to $HARNESS_CONSOLE_URL/api/beat
#                         (the harness console alert path), then the new state is written:
#                         `alert: sent (<n> FAIL lines)`
# The state is written only after a 2xx answer, so a failed send is tried again
# on the next run. A missing env value or a non-2xx answer prints one
# `::error::alert: not sent: <reason>` line and exits 1, with the state unchanged.
#
# Env:
#   HARNESS_CONSOLE_URL   the harness console base URL (repo variable)   required to send
#   HARNESS_ALERT_TOKEN   the bearer token of /api/beat (repo secret)    required to send
#   RUN_URL               the Actions run URL the alert names            optional
set -uo pipefail

if [[ $# -ne 2 ]]; then
  echo "::error::alert: not sent: usage: launch-check-alert.sh <check-output-file> <state-file>"
  exit 1
fi
OUT_FILE="$1"
STATE_FILE="$2"
if [[ ! -r "$OUT_FILE" ]]; then
  echo "::error::alert: not sent: cannot read the check output $OUT_FILE"
  exit 1
fi
for tool in curl jq sha256sum; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "::error::alert: not sent: $tool not found"
    exit 1
  fi
done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

grep -E '^FAIL ' "$OUT_FILE" >"$WORK/fail" || true
n="$(grep -c . "$WORK/fail" || true)"
state="$(sed -E 's/[0-9]+/N/g' "$WORK/fail" | LC_ALL=C sort)"
previous=""
if [[ -f "$STATE_FILE" ]]; then previous="$(cat "$STATE_FILE")"; fi

write_state() {
  mkdir -p "$(dirname "$STATE_FILE")" && printf '%s' "$1" >"$STATE_FILE.tmp" && mv -f "$STATE_FILE.tmp" "$STATE_FILE"
}

if [[ "$n" -eq 0 ]]; then
  write_state ""
  echo "alert: none (no FAIL lines)"
  exit 0
fi
if [[ "$state" == "$previous" ]]; then
  echo "alert: skipped (same FAIL lines as the previous run)"
  exit 0
fi

URL="${HARNESS_CONSOLE_URL:-}"
URL="${URL%/}"
if [[ -z "$URL" ]]; then
  echo "::error::alert: not sent: HARNESS_CONSOLE_URL is not set (repo variable)"
  exit 1
fi
if [[ -z "${HARNESS_ALERT_TOKEN:-}" ]]; then
  echo "::error::alert: not sent: HARNESS_ALERT_TOKEN is not set (repo secret)"
  exit 1
fi

hash="$(printf '%s' "$state" | sha256sum | cut -c1-12)"
lines="$(awk 'NR > 1 { printf " | " } { printf "%s", $0 }' "$WORK/fail")"
jq -cn \
  --arg akey "launch-check:tocsin:$hash" \
  --arg run "${RUN_URL:-no run URL}" \
  --arg lines "$lines" \
  '{kind: "fleet_alert", project: "tocsin", akey: $akey, line: ("tocsin launch-check FAIL (\($run)): " + ($lines | .[0:1500]))}' >"$WORK/beat.json"
# The token goes in a header file, not on the command line.
printf 'Authorization: Bearer %s\n' "$HARNESS_ALERT_TOKEN" >"$WORK/auth.h"

code="$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' -X POST \
  -H @"$WORK/auth.h" -H 'Content-Type: application/json' \
  --data-binary @"$WORK/beat.json" "$URL/api/beat" 2>"$WORK/curl.err")"
rc=$?
if [[ $rc -ne 0 ]]; then
  echo "::error::alert: not sent: POST $URL/api/beat: curl error: $(head -1 "$WORK/curl.err")"
  exit 1
fi
case "$code" in
  2??) ;;
  *)
    echo "::error::alert: not sent: POST $URL/api/beat: HTTP $code"
    exit 1
    ;;
esac
write_state "$state"
echo "alert: sent ($n FAIL lines)"
