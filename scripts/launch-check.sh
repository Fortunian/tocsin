#!/usr/bin/env bash
# launch-check.sh: the acceptance test of the Tocsin launch.
#
# It reads a running Tocsin (default https://tocsin.sh) and runs five checks:
#   node-cve     GET /v1/events/cve/CVE-2026-111497 lists fixed version 24.22.1
#   php-cve      GET /v1/events/cve/CVE-2026-109618 lists fixed version 8.4.27
#   check-node   GET /v1/check?node=24.22.0 has an affected item for CVE-2026-111497 with fixed_in 24.22.1
#   status       GET /v1/status lists sources; none has last_error set or last_ok_at older
#                than MAX_AGE_HOURS (a source with no first run yet prints a WARN line)
#   cli-connect  `$TOCSIN_CLI connect --dry-run` prints the MCP block for MCP_URL
#
# With COVERAGE_CHECK=1 (set after the OSV backfill, docs/BACKFILL.md) it runs three more:
#   cov-lodash   POST /v1/check npm lodash 4.17.15 lists CVE-2020-8203 and CVE-2021-23337
#   cov-django   POST /v1/check PyPI django 3.2.0 lists at least COV_DJANGO_MIN affected items
#   cov-count    for each OSV ecosystem in /v1/status coverage, the OSV ids Tocsin stores now
#                (`live_stored`, the daily count of TCS-111) are at least COV_MIN_PCT percent of
#                the ids in OSV's <eco>/modified_id.csv less the ids the ingest leaves out on
#                purpose (`live_skipped`: the MAL- ids and the ids OSV marks withdrawn today). An ecosystem with fewer than COV_SMALL_IDS OSV ids
#                needs every non-skipped id, less the ids OSV modified after the count (`live_counted_at`).
#                An ecosystem with no live count, or a live count older than COV_COUNT_MAX_AGE_HOURS, FAILs by name.
#                It prints `cov-count: <eco> <have> of <want> (<n> OSV ids, <s> skipped, needs <all|N%>;
#                backfill imported <imported>)` (plus `; <k> newer than the count` when k > 0), and
#                `cov-count: <eco> missing sample: <id> (<cause>), ...` when the count names missing ids.
#
# With PRODUCT_CHECK=1 (set after the product history backfill, TCS-129) it runs four more:
#   cov-product  every enabled catalog product in /v1/status products has at least one advisory;
#                it FAILs and names the products with none
#   stack-smoke  POST /v1/check product nginx 1.20.0 lists CVE-2021-23017
#   vendor-age   no vendor source (cvelist, nvd-cpe, vendor-*) has last_ok_at older than
#                VENDOR_MAX_AGE_HOURS (a vendor source with no first run yet FAILs too)
#   vendor-index no enabled vendor-* source has a last good index read (last_index_at) that is
#                null or older than VENDOR_MAX_AGE_HOURS; the FAIL names each source with its
#                last_index_at and last_index_entries (TCS-138). cvelist and nvd-cpe have no
#                index read, so this check does not judge them.
#
# With KEYS_CHECK=1 (a one-time operator run after the mail setup, docs/OPERATING.md) it runs one more:
#   keys-signup  POST /v1/keys for KEYS_CHECK_EMAIL answers 202 with status "sent" (it sends one real mail),
#                and its Tocsin-Mail-Dkim header (TCS-94) says the mail was DKIM signed. `signed` passes
#                as `ok keys-signup (dkim signed)`; `off` (no DKIM_PRIVATE_KEY on the worker) passes with
#                an unsigned note; `provider` (mail.provider is a provider that signs the mail itself,
#                Resend, TCS-97) passes as `ok keys-signup (dkim signed by the provider)`; `incomplete`
#                (the secret is set, a DKIM settings row is blank) or no header fails.
#
# It prints `ok <check>` or `FAIL <check>: <reason>` per check (plus `WARN <check>: ...`
# lines that do not fail a check), then
# `launch-check: <n> of <total> passed` (total 5, plus 3 with COVERAGE_CHECK=1, plus 4 with PRODUCT_CHECK=1, plus 1 with KEYS_CHECK=1).
# Exit 0 only when all of them pass, else exit 1.
# Without KEYS_CHECK it only reads: GET requests, POST /v1/check, and a dry run of the CLI with a throwaway HOME.
#
# Env (all optional):
#   BASE_URL       the Tocsin host               default https://tocsin.sh
#   TOCSIN_CLI     the CLI command               default npx --yes tocsin@latest
#   MCP_URL        the MCP URL the block names   default https://mcp.tocsin.sh/mcp
#   MAX_AGE_HOURS  max age of last_ok_at         default 24
#   COVERAGE_CHECK 1 runs the cov- checks        default unset (off)
#   COV_MIN_PCT    cov-count threshold, percent  default 90
#   COV_SMALL_IDS  under this many OSV ids, cov-count needs all  default 50
#   COV_COUNT_MAX_AGE_HOURS  max age of the live count (live_counted_at)  default 36
#   COV_DJANGO_MIN cov-django minimum count      default 10
#   OSV_BASE       the OSV export bucket         default https://osv-vulnerabilities.storage.googleapis.com
#   PRODUCT_CHECK  1 runs the product checks    default unset (off)
#   VENDOR_MAX_AGE_HOURS  vendor-age and vendor-index threshold   default 48
#   KEYS_CHECK     1 runs keys-signup            default unset (off)
#   KEYS_CHECK_EMAIL  the inbox keys-signup mails  no default; required when KEYS_CHECK=1
#
#   bash scripts/launch-check.sh
#   BASE_URL=http://localhost:8787 TOCSIN_CLI="node packages/cli/bin/tocsin.js" bash scripts/launch-check.sh
#   KEYS_CHECK=1 KEYS_CHECK_EMAIL=you@example.com bash scripts/launch-check.sh
set -uo pipefail

BASE_URL="${BASE_URL:-https://tocsin.sh}"
BASE_URL="${BASE_URL%/}"
TOCSIN_CLI="${TOCSIN_CLI:-npx --yes tocsin@latest}"
MCP_URL="${MCP_URL:-https://mcp.tocsin.sh/mcp}"
MAX_AGE_HOURS="${MAX_AGE_HOURS:-24}"
COVERAGE_CHECK="${COVERAGE_CHECK:-}"
COV_MIN_PCT="${COV_MIN_PCT:-90}"
COV_SMALL_IDS="${COV_SMALL_IDS:-50}"
COV_COUNT_MAX_AGE_HOURS="${COV_COUNT_MAX_AGE_HOURS:-36}"
COV_DJANGO_MIN="${COV_DJANGO_MIN:-10}"
OSV_BASE="${OSV_BASE:-https://osv-vulnerabilities.storage.googleapis.com}"
OSV_BASE="${OSV_BASE%/}"
PRODUCT_CHECK="${PRODUCT_CHECK:-}"
VENDOR_MAX_AGE_HOURS="${VENDOR_MAX_AGE_HOURS:-48}"
KEYS_CHECK="${KEYS_CHECK:-}"
KEYS_CHECK_EMAIL="${KEYS_CHECK_EMAIL:-}"
TOTAL=5
if [[ "$COVERAGE_CHECK" == "1" ]]; then TOTAL=$((TOTAL + 3)); fi
if [[ "$PRODUCT_CHECK" == "1" ]]; then TOTAL=$((TOTAL + 4)); fi
if [[ "$KEYS_CHECK" == "1" ]]; then TOTAL=$((TOTAL + 1)); fi

for tool in curl jq; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "FAIL preflight: $tool not found"
    exit 1
  fi
done
for knob in MAX_AGE_HOURS VENDOR_MAX_AGE_HOURS COV_MIN_PCT COV_SMALL_IDS COV_COUNT_MAX_AGE_HOURS COV_DJANGO_MIN; do
  if ! [[ "${!knob}" =~ ^[0-9]+$ ]]; then
    echo "FAIL preflight: $knob must be a whole number, got '${!knob}'"
    exit 1
  fi
done
if [[ "$KEYS_CHECK" == "1" && -z "$KEYS_CHECK_EMAIL" ]]; then
  echo "FAIL preflight: KEYS_CHECK_EMAIL must be set when KEYS_CHECK=1"
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
BODY_FILE="$WORK/body"
PASSED=0
REASON=""

ok() {
  echo "ok $1"
  PASSED=$((PASSED + 1))
}
fail() { echo "FAIL $1: $2"; }

# get <path>: on success the JSON body is in $BODY_FILE and it returns 0.
# On failure it sets REASON and returns 1.
get() {
  local code
  if ! code="$(curl -sS --max-time 20 -o "$BODY_FILE" -w '%{http_code}' "$BASE_URL$1" 2>"$WORK/curl.err")"; then
    REASON="GET $1: curl error: $(head -1 "$WORK/curl.err")"
    return 1
  fi
  if [[ "$code" != "200" ]]; then
    REASON="GET $1: HTTP $code"
    return 1
  fi
  if ! jq -e . "$BODY_FILE" >/dev/null 2>&1; then
    REASON="GET $1: body is not JSON"
    return 1
  fi
  return 0
}

# fixed_check <check> <cve> <version>: the advisory lists <version> in fixed_versions.
fixed_check() {
  if ! get "/v1/events/cve/$2"; then
    fail "$1" "$REASON"
    return
  fi
  if jq -e --arg v "$3" '(.fixed_versions // []) | index($v) != null' "$BODY_FILE" >/dev/null; then
    ok "$1"
  else
    fail "$1" "$2 fixed_versions $(jq -c '.fixed_versions' "$BODY_FILE") has no $3"
  fi
}

fixed_check node-cve CVE-2026-111497 24.22.1
fixed_check php-cve CVE-2026-109618 8.4.27

# check-node: node 24.22.0 is affected, and CVE-2026-111497 says to upgrade to 24.22.1.
if ! get "/v1/check?node=24.22.0"; then
  fail check-node "$REASON"
elif jq -e '
    (.affected | type == "array" and length >= 1)
    and any(.affected[]; ((.cve_ids // []) | index("CVE-2026-111497") != null) and .fixed_in == "24.22.1")
  ' "$BODY_FILE" >/dev/null; then
  ok check-node
else
  fail check-node "node 24.22.0: no affected item for CVE-2026-111497 with fixed_in 24.22.1 ($(jq -c '[.affected[]? | {cve_ids, fixed_in}]' "$BODY_FILE"))"
fi

# status: every enabled source is ok. A source FAILs when its last run left an
# error (last_error set), or when its last_ok_at is older than MAX_AGE_HOURS.
# A source with no last_ok_at and no error has not had its first cron yet (a
# source added in the last deploy). /v1/status carries no created time, so its
# age is not known: it gets a WARN line, not a FAIL. D1 stores toISOString()
# values with milliseconds; fromdateiso8601 refuses fractions, so they are cut first.
if ! get "/v1/status"; then
  fail status "$REASON"
else
  verdict="$(jq -c --argjson now "$(date -u +%s)" --argjson max "$((MAX_AGE_HOURS * 3600))" '
    (.sources // []) as $s
    | if ($s | length) == 0 then {fail: ["no sources listed"], warn: []}
      else ($s | map(
          if .last_error != null then {fail: "\(.id) (last error: \(.last_error))"}
          elif .last_ok_at == null then {warn: "\(.id) has not succeeded yet (no first cron run)"}
          else (.last_ok_at | sub("\\.[0-9]+Z$"; "Z") | try fromdateiso8601 catch null) as $t
            | if $t == null then {fail: "\(.id) (unreadable last_ok_at \(.last_ok_at))"}
              elif ($now - $t) > $max then {fail: "\(.id) (last ok \(.last_ok_at))"}
              else {} end
          end)) as $v
        | {fail: [$v[] | .fail // empty], warn: [$v[] | .warn // empty]}
      end
  ' "$BODY_FILE" 2>&1)"
  if ! jq -e 'type == "object"' >/dev/null 2>&1 <<<"$verdict"; then
    fail status "cannot read /v1/status sources: $verdict"
  else
    jq -r '.warn[] | "WARN status: \(.)"' <<<"$verdict"
    failed="$(jq -r '.fail | join(", ")' <<<"$verdict")"
    if [[ -z "$failed" ]]; then
      ok status
    else
      fail status "not ok (max age ${MAX_AGE_HOURS} h): $failed"
    fi
  fi
fi

# cli-connect: a dry run with a throwaway HOME, so no real agent config is read or written.
# The exit code is only reported: a HOME with no agent tool still prints the generic block.
mkdir -p "$WORK/home"
# shellcheck disable=SC2086 # TOCSIN_CLI is a command line, split on purpose.
cli_out="$(HOME="$WORK/home" USERPROFILE="$WORK/home" timeout 120 $TOCSIN_CLI connect --dry-run 2>&1)"
cli_rc=$?
if [[ "$cli_out" == *"$MCP_URL"* ]] && { [[ "$cli_out" == *'"mcpServers"'* ]] || [[ "$cli_out" == *"[mcp_servers.tocsin]"* ]]; }; then
  ok cli-connect
else
  fail cli-connect "'$TOCSIN_CLI connect --dry-run' (exit $cli_rc) printed no MCP block for $MCP_URL: $(echo "$cli_out" | head -3 | tr '\n' ' ')"
fi

# post_check <path> <json>: POST JSON; on success the body is in $BODY_FILE.
post_check() {
  local code
  if ! code="$(curl -sS --max-time 20 -o "$BODY_FILE" -w '%{http_code}' -H 'Content-Type: application/json' --data "$2" "$BASE_URL$1" 2>"$WORK/curl.err")"; then
    REASON="POST $1: curl error: $(head -1 "$WORK/curl.err")"
    return 1
  fi
  if [[ "$code" != "200" ]]; then
    REASON="POST $1: HTTP $code"
    return 1
  fi
  if ! jq -e . "$BODY_FILE" >/dev/null 2>&1; then
    REASON="POST $1: body is not JSON"
    return 1
  fi
  return 0
}

if [[ "$COVERAGE_CHECK" == "1" ]]; then
  # cov-lodash: two well-known lodash CVEs for a version below both fixes.
  if ! post_check /v1/check '{"dependencies":[{"ecosystem":"npm","name":"lodash","version":"4.17.15"}]}'; then
    fail cov-lodash "$REASON"
  else
    missing="$(jq -r '[.affected[]?.cve_ids[]?] as $c | ["CVE-2020-8203", "CVE-2021-23337"] - $c | join(", ")' "$BODY_FILE")"
    if [[ -z "$missing" ]]; then ok cov-lodash; else fail cov-lodash "npm lodash 4.17.15: no affected item for $missing"; fi
  fi

  # cov-django: an old django release has many advisories.
  if ! post_check /v1/check '{"dependencies":[{"ecosystem":"PyPI","name":"django","version":"3.2.0"}]}'; then
    fail cov-django "$REASON"
  else
    n="$(jq '.affected | length' "$BODY_FILE")"
    if [[ "$n" -ge "$COV_DJANGO_MIN" ]]; then ok cov-django; else fail cov-django "PyPI django 3.2.0: $n affected, want at least $COV_DJANGO_MIN"; fi
  fi

  # cov-count: the live stored OSV ids per ecosystem (backfill plus the
  # incremental cron, counted daily, TCS-111) against OSV's own id list, less
  # the ids the ingest leaves out on purpose (`live_skipped`: MAL- and withdrawn).
  # Those ids are in the CSV and in `live_skipped`, so they are not filtered here.
  # The backfill run counter `imported` is printed, never used. A missing live
  # count (an older worker, or no count yet) is not 0: the ecosystem FAILs. A
  # count older than COV_COUNT_MAX_AGE_HOURS FAILs with its age: the daily job
  # (41 4 * * *) has stopped writing it. Fields are split on the unit separator
  # (0x1f), so an empty field stays in its place.
  if ! get "/v1/status"; then
    fail cov-count "$REASON"
  else
    jq -r '.coverage[]? | select(.imported != null)
      | def num: if type == "number" then tostring else "" end;
      def epoch: if type == "string" then (sub("\\.[0-9]+Z$"; "Z") | try (fromdateiso8601 | tostring) catch "") else "" end;
      [.ecosystem, (.live_stored | num), (.live_skipped | num), (.imported | tostring),
       (.live_counted_at // ""), (.live_counted_at | epoch),
       ((.live_missing_sample // []) | map("\(.id) (\(.cause))") | join(", "))]
      | join("\u001f")' "$BODY_FILE" >"$WORK/cov.tsv"
    short=()
    now_s="$(date -u +%s)"
    if [[ ! -s "$WORK/cov.tsv" ]]; then short+=("no OSV ecosystem in /v1/status coverage"); fi
    while IFS=$'\x1f' read -r eco have skipped imported counted_at counted_s sample; do
      if [[ -z "$have" || -z "$skipped" ]]; then
        short+=("$eco (no live count in /v1/status)")
        continue
      fi
      if [[ -z "$counted_s" ]]; then
        short+=("$eco (no valid live count time: ${counted_at:-null})")
        continue
      fi
      age_h=$(((now_s - counted_s) / 3600))
      if (( now_s - counted_s > COV_COUNT_MAX_AGE_HOURS * 3600 )); then
        short+=("$eco (live count is $age_h hours old, counted $counted_at; max $COV_COUNT_MAX_AGE_HOURS)")
        continue
      fi
      csv_url="$OSV_BASE/$(jq -rn --arg e "$eco" '$e | @uri')/modified_id.csv"
      if ! curl -sS --max-time 120 -f -o "$WORK/ids.csv" "$csv_url" 2>"$WORK/curl.err"; then
        short+=("$eco (cannot read $csv_url: $(head -1 "$WORK/curl.err"))")
        continue
      fi
      osv="$(cut -d, -f2 "$WORK/ids.csv" | grep -c . || true)"
      want=$((osv - skipped))
      # A CSV older than the count can list fewer ids than the count skipped.
      if (( want < 0 )); then want=0; fi
      newer_note=""
      if (( osv < COV_SMALL_IDS )); then
        needs="all"
        # An id OSV modified after the count may be new since then: the count
        # could not see it. Times are ISO 8601 UTC; the first 19 characters
        # compare as seconds.
        newer="$(awk -F, -v c="${counted_at:0:19}" 'NF >= 2 && substr($1, 1, 19) > c { n++ } END { print n + 0 }' "$WORK/ids.csv")"
        if (( newer > 0 )); then newer_note="; $newer newer than the count"; fi
        (( have >= want - newer )) || short+=("$eco $have of $want (backfill $imported)")
      else
        needs="${COV_MIN_PCT}%"
        (( have * 100 >= want * COV_MIN_PCT )) || short+=("$eco $have of $want (backfill $imported)")
      fi
      echo "cov-count: $eco $have of $want ($osv OSV ids, $skipped skipped, needs $needs; backfill imported $imported$newer_note)"
      if [[ -n "$sample" ]]; then echo "cov-count: $eco missing sample: $sample"; fi
    done <"$WORK/cov.tsv"
    if [[ ${#short[@]} -eq 0 ]]; then
      ok cov-count
    else
      joined="$(printf '%s; ' "${short[@]}")"
      fail cov-count "under the threshold (${COV_MIN_PCT}%, or all under ${COV_SMALL_IDS} OSV ids): ${joined%; }"
    fi
  fi
fi

# The product checks (TCS-129).
if [[ "$PRODUCT_CHECK" == "1" ]]; then
  # cov-product: every enabled catalog product has at least one advisory.
  if ! get "/v1/status"; then
    fail cov-product "$REASON"
  elif ! jq -e '.products | type == "object"' "$BODY_FILE" >/dev/null; then
    fail cov-product "/v1/status has no products block (a worker older than TCS-129)"
  else
    enabled="$(jq -r '.products.enabled' "$BODY_FILE")"
    missing="$(jq -r '.products.uncovered | length' "$BODY_FILE")"
    if [[ "$enabled" == "0" ]]; then
      fail cov-product "no enabled catalog product"
    elif [[ "$missing" == "0" ]]; then
      ok cov-product
    else
      fail cov-product "$missing of $enabled enabled products have no advisory: $(jq -r '.products.uncovered | join(", ")' "$BODY_FILE")"
    fi
  fi

  # stack-smoke: a pinned old version returns a known advisory.
  body='{"dependencies":[{"ecosystem":"product","name":"nginx","version":"1.20.0"}]}'
  if ! code="$(curl -sS --max-time 20 -o "$BODY_FILE" -w '%{http_code}' -H 'Content-Type: application/json' --data "$body" "$BASE_URL/v1/check" 2>"$WORK/curl.err")"; then
    fail stack-smoke "POST /v1/check: curl error: $(head -1 "$WORK/curl.err")"
  elif [[ "$code" != "200" ]]; then
    fail stack-smoke "POST /v1/check: HTTP $code"
  elif jq -e 'any(.affected[]?; (.cve_ids // []) | index("CVE-2021-23017") != null)' "$BODY_FILE" >/dev/null 2>&1; then
    ok stack-smoke
  else
    fail stack-smoke "nginx 1.20.0 has no affected item for CVE-2021-23017 ($(jq -c '[.affected[]? | .cve_ids]' "$BODY_FILE" 2>/dev/null))"
  fi

  # vendor-age: a vendor source older than VENDOR_MAX_AGE_HOURS fails.
  if ! get "/v1/status"; then
    fail vendor-age "$REASON"
  else
    old="$(jq -r --argjson now "$(date -u +%s)" --argjson max "$((VENDOR_MAX_AGE_HOURS * 3600))" '
      [(.sources // [])[] | select(.id == "cvelist" or .id == "nvd-cpe" or (.id | startswith("vendor-")))
       | if .last_ok_at == null then "\(.id) (no ok run yet)"
         else (.last_ok_at | sub("\\.[0-9]+Z$"; "Z") | try fromdateiso8601 catch null) as $t
         | if $t == null or ($now - $t) > $max then "\(.id) (last ok \(.last_ok_at))" else empty end
         end] | join(", ")' "$BODY_FILE")"
    if [[ -z "$old" ]]; then
      ok vendor-age
    else
      fail vendor-age "older than ${VENDOR_MAX_AGE_HOURS} h: $old"
    fi
  fi

  # vendor-index: a vendor-* source whose last good index read is null or older
  # than VENDOR_MAX_AGE_HOURS fails (TCS-138). /v1/status lists enabled sources only.
  if ! get "/v1/status"; then
    fail vendor-index "$REASON"
  else
    stale="$(jq -r --argjson now "$(date -u +%s)" --argjson max "$((VENDOR_MAX_AGE_HOURS * 3600))" '
      [(.sources // [])[] | select(.id | startswith("vendor-"))
       | if .last_index_at == null then "\(.id) (no index read yet)"
         else (.last_index_at | sub("\\.[0-9]+Z$"; "Z") | try fromdateiso8601 catch null) as $t
         | if $t == null or ($now - $t) > $max
           then "\(.id) (last index read \(.last_index_at), \(.last_index_entries // "null") entries)"
           else empty end
         end] | join(", ")' "$BODY_FILE")"
    if [[ -z "$stale" ]]; then
      ok vendor-index
    else
      fail vendor-index "no good index read in ${VENDOR_MAX_AGE_HOURS} h: $stale"
    fi
  fi
fi

# keys-signup: the mail setup works end to end. 202 means the provider took the
# mail; 503 means mail is not configured (no secret) or the daily cap is hit.
if [[ "$KEYS_CHECK" == "1" ]]; then
  body="$(jq -cn --arg e "$KEYS_CHECK_EMAIL" '{email: $e}')"
  if ! code="$(curl -sS --max-time 20 -o "$BODY_FILE" -D "$WORK/keys.headers" -w '%{http_code}' -H 'Content-Type: application/json' --data "$body" "$BASE_URL/v1/keys" 2>"$WORK/curl.err")"; then
    fail keys-signup "POST /v1/keys: curl error: $(head -1 "$WORK/curl.err")"
  elif [[ "$code" == "503" ]]; then
    fail keys-signup "POST /v1/keys: HTTP 503 (mail not configured or daily cap hit, docs/OPERATING.md)"
  elif [[ "$code" != "202" ]]; then
    fail keys-signup "POST /v1/keys: HTTP $code"
  elif jq -e '.status == "sent"' "$BODY_FILE" >/dev/null 2>&1; then
    dkim="$(tr -d '\r' <"$WORK/keys.headers" | awk -F': *' 'tolower($1) == "tocsin-mail-dkim" { v = $2 } END { print v }')"
    case "$dkim" in
      signed) ok "keys-signup (dkim signed)" ;;
      provider) ok "keys-signup (dkim signed by the provider)" ;;
      off) ok "keys-signup (unsigned: DKIM_PRIVATE_KEY not set on the worker)" ;;
      incomplete) fail keys-signup "POST /v1/keys: HTTP 202 but DKIM_PRIVATE_KEY is set and a DKIM settings row is blank: mail went out unsigned (docs/OPERATING.md, Switching back to MailChannels)" ;;
      *) fail keys-signup "POST /v1/keys: HTTP 202 with no Tocsin-Mail-Dkim header: the worker is older than TCS-94" ;;
    esac
  else
    fail keys-signup "POST /v1/keys: HTTP 202 but the body has no status \"sent\": $(head -c 200 "$BODY_FILE")"
  fi
fi

echo "launch-check: $PASSED of $TOTAL passed"
[[ "$PASSED" -eq "$TOTAL" ]]
