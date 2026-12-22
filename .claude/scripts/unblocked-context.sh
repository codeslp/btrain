#!/usr/bin/env bash
# unblocked-context.sh — thin sub-wrapper around the Unblocked CLI for repo-local skills.
#
# Always emits a JSON object on stdout (never bare error text), so downstream
# `jq` calls in skills don't need to special-case missing-CLI / unauthed
# environments.
#
# Sub-commands:
#   research <query> [--effort low|medium|high] [--limit N]
#   search-issues|search-prs|search-messages|search-code|search-documentation <query> [--limit N]
#   query-issues|query-prs <query> [--projects X]... [--user-name Y] [--limit N]
#   get-urls <url1> [url2 ...]
#   get-rules <owner/repo> [--task T] [--language L] [--rule-id ID] [--paths P]...
#
# Notes:
#   --effort is only valid on `research` (the CLI rejects it on search/query).
#   --limit is implemented as `jq '.sources[:N]'`; the CLI has no --limit flag.
#   --projects / --user-name are only valid on `query-*`.
#
#   `_status` names a safe failure category. Error text from the provider is
#   dropped, because it can quote private content and cannot prove a quota.
#
# Exit codes:
#   0   success, OR a graceful skip (CLI missing, unauthed, malformed output) — see `_skipped`
#   2   the CLI returned a real error other than UNAUTHENTICATED — `error` holds the category
#   64  bad invocation (caller passed wrong args)

set -uo pipefail

DEFAULT_LIMIT=5

usage() {
  cat <<'EOF' >&2
Usage: unblocked-context.sh <subcommand> [args]

Subcommands:
  research <query> [--effort low|medium|high] [--limit N]
  search-issues <query> [--limit N]
  search-prs <query> [--limit N]
  search-messages <query> [--limit N]
  search-code <query> [--limit N]
  search-documentation <query> [--limit N]
  query-issues <query> [--projects X]... [--user-name Y] [--limit N]
  query-prs <query> [--projects X]... [--user-name Y] [--limit N]
  get-urls <url1> [url2 ...]
  get-rules <owner/repo> [--task code-review|code-generation|code-questions]
            [--language L] [--rule-id ID] [--paths P]...
EOF
  exit 64
}

emit_skip() {
  jq -cn --arg reason "$1" --arg status "$2" '{sources: [], _skipped: $reason, _status: $status}'
}

die_usage() {
  echo "$1" >&2
  exit 64
}

require_value() {
  local opt="$1"
  local value="${2:-}"
  if [ -z "$value" ] || [[ "$value" == --* ]]; then
    die_usage "$sub: $opt requires a value"
  fi
}

validate_limit() {
  case "$limit" in
    ''|*[!0-9]*) die_usage "$sub: --limit must be a non-negative integer" ;;
  esac
}

if ! command -v jq >/dev/null 2>&1; then
  printf '{"sources":[],"_skipped":"jq not installed","_status":"missing-tool"}\n'
  exit 0
fi

if ! command -v unblocked >/dev/null 2>&1; then
  emit_skip "unblocked CLI not installed" missing-tool
  exit 0
fi

[ $# -lt 1 ] && usage
sub="$1"
shift

# Only an exact error code from the CLI counts. Prose, a partial match and an
# unlisted code are all unknown.
status_for() {
  case "$1" in
    UNAUTHENTICATED|AUTH_REQUIRED) echo authentication ;;
    SUBSCRIPTION_REQUIRED) echo subscription ;;
    QUOTA_EXCEEDED) echo quota ;;
    RATE_LIMITED|SERVICE_UNAVAILABLE) echo outage ;;
    TIMEOUT) echo timeout ;;
    *) echo unknown ;;
  esac
}

# Run the CLI and shape the result.
# Args: <jq_filter> <cli_arg>...
run_unblocked() {
  local jq_filter="$1"
  shift
  local raw
  raw=$(unblocked "$@" 2>/dev/null)
  local rc=$?

  if [ -z "$raw" ]; then
    emit_skip "unblocked returned empty output (exit $rc)" unknown
    return 0
  fi

  if ! printf '%s' "$raw" | jq -e 'type == "object"' >/dev/null 2>&1; then
    emit_skip "unblocked returned non-JSON output" malformed
    return 0
  fi

  if printf '%s' "$raw" | jq -e '.error // empty' >/dev/null; then
    local code status
    code=$(printf '%s' "$raw" | jq -r '.error | strings')
    status=$(status_for "$code")
    if [ "$code" = "UNAUTHENTICATED" ]; then
      emit_skip "unblocked unauthed; run \`unblocked auth\`" "$status"
      return 0
    fi
    # A stated reset is kept only for a confirmed quota, and only as a date.
    printf '%s' "$raw" | jq -c --arg status "$status" '{sources: [], error: $status, _status: $status}
      + (if $status == "quota" then (.resetAt | strings | select(test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$")) | {resetAt: .}) // {} else {} end)'
    return 2
  fi

  printf '%s' "$raw" | jq -c "($jq_filter) + (if .partial == true then {_status: \"partial\"} else {} end)" 2>/dev/null \
    || emit_skip "unblocked returned an unexpected result" malformed
}

case "$sub" in
  research)
    [ $# -lt 1 ] && usage
    query="$1"; shift
    effort=""
    limit="$DEFAULT_LIMIT"
    while [ $# -gt 0 ]; do
      case "$1" in
        --effort) require_value "$1" "${2:-}"; effort="$2"; shift 2 ;;
        --limit)  require_value "$1" "${2:-}"; limit="$2"; shift 2 ;;
        *) echo "research: unknown arg: $1" >&2; exit 64 ;;
      esac
    done
    validate_limit
    args=(context-research --query "$query")
    [ -n "$effort" ] && args+=(--effort "$effort")
    run_unblocked "{summary: (.summary // \"\"), sources: ([.sources[] | {title, url, sourceType}][:$limit])}" "${args[@]}"
    ;;

  search-issues|search-prs|search-messages|search-code|search-documentation)
    [ $# -lt 1 ] && usage
    query="$1"; shift
    limit="$DEFAULT_LIMIT"
    while [ $# -gt 0 ]; do
      case "$1" in
        --limit) require_value "$1" "${2:-}"; limit="$2"; shift 2 ;;
        *) echo "$sub: unknown arg: $1" >&2; exit 64 ;;
      esac
    done
    validate_limit
    run_unblocked "{sources: ([.sources[] | {title, url, sourceType}][:$limit])}" \
      "context-$sub" --query "$query"
    ;;

  query-issues|query-prs)
    [ $# -lt 1 ] && usage
    query="$1"; shift
    limit="$DEFAULT_LIMIT"
    projects=()
    user_name=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --projects)  require_value "$1" "${2:-}"; projects+=("$2"); shift 2 ;;
        --user-name) require_value "$1" "${2:-}"; user_name="$2"; shift 2 ;;
        --limit)     require_value "$1" "${2:-}"; limit="$2"; shift 2 ;;
        *) echo "$sub: unknown arg: $1" >&2; exit 64 ;;
      esac
    done
    validate_limit
    args=(context-"$sub" --query "$query")
    if [ ${#projects[@]} -gt 0 ]; then
      for p in "${projects[@]}"; do args+=(--projects "$p"); done
    fi
    [ -n "$user_name" ] && args+=(--user-name "$user_name")
    run_unblocked "{sources: ([.sources[] | {title, url, sourceType}][:$limit])}" "${args[@]}"
    ;;

  get-urls)
    [ $# -lt 1 ] && usage
    args=(context-get-urls)
    for u in "$@"; do args+=(--urls "$u"); done
    run_unblocked "." "${args[@]}"
    ;;

  get-rules)
    [ $# -lt 1 ] && usage
    repo_name="$1"; shift
    task=""
    language=""
    rule_id=""
    paths=()
    while [ $# -gt 0 ]; do
      case "$1" in
        --task)     require_value "$1" "${2:-}"; task="$2"; shift 2 ;;
        --language) require_value "$1" "${2:-}"; language="$2"; shift 2 ;;
        --rule-id)  require_value "$1" "${2:-}"; rule_id="$2"; shift 2 ;;
        --paths)    require_value "$1" "${2:-}"; paths+=("$2"); shift 2 ;;
        *) echo "get-rules: unknown arg: $1" >&2; exit 64 ;;
      esac
    done
    args=(context-get-rules --repo-name "$repo_name")
    [ -n "$task" ] && args+=(--task "$task")
    [ -n "$language" ] && args+=(--language "$language")
    [ -n "$rule_id" ] && args+=(--rule-id "$rule_id")
    if [ ${#paths[@]} -gt 0 ]; then
      for p in "${paths[@]}"; do args+=(--paths "$p"); done
    fi
    run_unblocked "." "${args[@]}"
    ;;

  -h|--help|help)
    usage
    ;;

  *)
    echo "Unknown sub-command: $sub" >&2
    usage
    ;;
esac
