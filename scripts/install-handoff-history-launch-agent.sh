#!/bin/bash

set -euo pipefail
# `cd` searches CDPATH for a relative path and prints what it finds, which would
# end up in the paths below.
unset CDPATH

ROOT_DIR="$(cd -- "$(dirname -- "$0")/.." && pwd)"
CODEX_BASE="${CODEX_HOME:-$HOME/.codex}"

slugify_repo_name() {
  local value="${1:-repo}"
  value="$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9]/_/g')"
  while [[ "$value" == *"__"* ]]; do
    value="${value//__/_}"
  done
  value="${value#_}"
  value="${value%_}"
  if [ -z "$value" ]; then
    value="repo"
  fi
  printf '%s' "$value"
}

# The settings file is read, never sourced: a space, a quote or a command
# substitution in a saved path is data here, not shell text. The format stays
# NAME=value so files written by earlier versions are still read.
SETTINGS_HISTORY_PATH="${HANDOFF_HISTORY_PATH:-}"
SETTINGS_WATCH_CONFIG_PATH=""
read_agent_settings() {
  local settings_path="$1"
  local line=""
  local name=""
  local value=""
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      *=*) ;;
      *) continue ;;
    esac
    name="${line%%=*}"
    value="${line#*=}"
    case "$value" in
      '"'*'"')
        value="${value#\"}"
        value="${value%\"}"
        ;;
      "'"*"'")
        value="${value#\'}"
        value="${value%\'}"
        ;;
    esac
    case "$name" in
      HANDOFF_HISTORY_PATH) SETTINGS_HISTORY_PATH="$value" ;;
      HANDOFF_WATCH_CONFIG_PATH) SETTINGS_WATCH_CONFIG_PATH="$value" ;;
    esac
  done <"$settings_path"
}

# The settings file and the watch list hold one value per line, so a path with a
# line break in it would come back as two broken paths on the next install.
require_single_line() {
  local label="$1"
  local value="$2"
  case "$value" in
    *$'\n'*)
      echo "$label must not contain a line break: $value" >&2
      exit 1
      ;;
  esac
}

# From bash 5.2 on, an unquoted & in a replacement stands for the matched text.
# Older versions do not know the option and need nothing.
shopt -u patsub_replacement 2>/dev/null || true
xml_escape() {
  local value="$1"
  value="${value//&/&amp;}"
  value="${value//</&lt;}"
  value="${value//>/&gt;}"
  value="${value//\"/&quot;}"
  value="${value//\'/&apos;}"
  printf '%s' "$value"
}

# Written to a temporary file in the same folder and renamed, so a run that
# fails part way leaves the installed file in place.
write_file_atomically() {
  local target="$1"
  local dir=""
  local tmp=""
  dir="$(dirname -- "$target")"
  tmp="$(mktemp "$dir/.handoff-history-agent.XXXXXX")"
  if ! cat >"$tmp"; then
    rm -f -- "$tmp"
    return 1
  fi
  chmod 644 "$tmp"
  mv -f -- "$tmp" "$target"
}

append_watch_path() {
  local watch_list_path="$1"
  local repo_path="$2"
  if grep -F -x -q -e "$repo_path" -- "$watch_list_path"; then
    return 0
  fi
  # A list that lost its last line break would otherwise join two paths.
  if [ -s "$watch_list_path" ] && [ -n "$(tail -c 1 <"$watch_list_path")" ]; then
    printf '\n' >>"$watch_list_path"
  fi
  printf '%s\n' "$repo_path" >>"$watch_list_path"
}

REPO_NAME="$(basename -- "$ROOT_DIR")"
if [ -f "$ROOT_DIR/package.json" ] && grep -Eq '"name"[[:space:]]*:[[:space:]]*"btrain"' "$ROOT_DIR/package.json"; then
  REPO_NAME="btrain"
fi
DEFAULT_REPO_SLUG="$(slugify_repo_name "$REPO_NAME")"
REPO_SLUG="${HANDOFF_AGENT_REPO_SLUG_OVERRIDE:-$DEFAULT_REPO_SLUG}"
DEFAULT_LABEL="com.codeslp.handoff-history.${REPO_SLUG//_/-}"
LEGACY_REPO_SLUG=""
LEGACY_DEFAULT_LABEL=""
if [ "$REPO_SLUG" = "btrain" ]; then
  LEGACY_REPO_SLUG="ai_sales_brain_train"
  LEGACY_DEFAULT_LABEL="com.codeslp.handoff-history.ai-sales-brain-train"
fi

CONFIG_DIR="${HANDOFF_AGENT_CONFIG_DIR_OVERRIDE:-$CODEX_BASE/collab/$REPO_SLUG}"
CONFIG_PATH="$CONFIG_DIR/handoff-history-agent.env"
WATCH_LIST_PATH="$CONFIG_DIR/handoff-watch-paths.txt"
NODE_PATH="${NODE_PATH_OVERRIDE:-$(command -v node)}"
STATE_PATH="${HANDOFF_HISTORY_STATE_PATH_OVERRIDE:-$CONFIG_DIR/handoff-history-state.json}"
LOG_DIR="$CONFIG_DIR"
STDOUT_LOG="$LOG_DIR/handoff-history-agent.log"
STDERR_LOG="$LOG_DIR/handoff-history-agent.err.log"
LABEL="${HANDOFF_HISTORY_AGENT_LABEL_OVERRIDE:-$DEFAULT_LABEL}"
PLIST_PATH="${HANDOFF_HISTORY_AGENT_PLIST_PATH_OVERRIDE:-$HOME/Library/LaunchAgents/$LABEL.plist}"
LEGACY_LABEL="${HANDOFF_HISTORY_AGENT_LEGACY_LABEL_OVERRIDE:-$LEGACY_DEFAULT_LABEL}"
LEGACY_CONFIG_DIR=""
LEGACY_CONFIG_PATH=""
LEGACY_WATCH_LIST_PATH=""
if [ -n "$LEGACY_REPO_SLUG" ]; then
  LEGACY_CONFIG_DIR="$CODEX_BASE/collab/$LEGACY_REPO_SLUG"
  LEGACY_CONFIG_PATH="$LEGACY_CONFIG_DIR/handoff-history-agent.env"
  LEGACY_WATCH_LIST_PATH="$LEGACY_CONFIG_DIR/handoff-watch-paths.txt"
fi

if [ -f "$CONFIG_PATH" ]; then
  read_agent_settings "$CONFIG_PATH"
elif [ -n "$LEGACY_CONFIG_PATH" ] && [ -f "$LEGACY_CONFIG_PATH" ]; then
  read_agent_settings "$LEGACY_CONFIG_PATH"
fi

HISTORY_PATH="${HANDOFF_HISTORY_PATH_OVERRIDE:-$SETTINGS_HISTORY_PATH}"
WATCH_REPO_PATH="${WATCH_REPO_PATH_OVERRIDE:-$ROOT_DIR}"

if [ -z "$HISTORY_PATH" ]; then
  echo "HANDOFF_HISTORY_PATH_OVERRIDE or HANDOFF_HISTORY_PATH must be set." >&2
  exit 1
fi

require_single_line "HANDOFF_HISTORY_PATH" "$HISTORY_PATH"
require_single_line "The watch list path" "$WATCH_LIST_PATH"
require_single_line "The repo path" "$WATCH_REPO_PATH"

mkdir -p -- "$LOG_DIR"
mkdir -p -- "$(dirname -- "$PLIST_PATH")"

bash "$ROOT_DIR/scripts/register-handoff-watch-path.sh" "$WATCH_REPO_PATH"

if [ -n "$LEGACY_WATCH_LIST_PATH" ] && [ -f "$LEGACY_WATCH_LIST_PATH" ] && [ "$LEGACY_WATCH_LIST_PATH" != "$WATCH_LIST_PATH" ]; then
  # Preserve previously registered repos when migrating the shared launchd agent.
  while IFS= read -r repo_path || [ -n "$repo_path" ]; do
    if [ -n "$repo_path" ]; then
      append_watch_path "$WATCH_LIST_PATH" "$repo_path"
    fi
  done <"$LEGACY_WATCH_LIST_PATH"
fi

write_file_atomically "$CONFIG_PATH" <<ENVFILE
HANDOFF_HISTORY_PATH=$HISTORY_PATH
HANDOFF_WATCH_CONFIG_PATH=$WATCH_LIST_PATH
ENVFILE

ESCAPED_LABEL="$(xml_escape "$LABEL")"
ESCAPED_ROOT_DIR="$(xml_escape "$ROOT_DIR")"
ESCAPED_HISTORY_PATH="$(xml_escape "$HISTORY_PATH")"
ESCAPED_WATCH_LIST_PATH="$(xml_escape "$WATCH_LIST_PATH")"
ESCAPED_STATE_PATH="$(xml_escape "$STATE_PATH")"
ESCAPED_NODE_PATH="$(xml_escape "$NODE_PATH")"
ESCAPED_WATCHER_PATH="$(xml_escape "$ROOT_DIR/scripts/handoff-history-watcher.mjs")"
ESCAPED_STDOUT_LOG="$(xml_escape "$STDOUT_LOG")"
ESCAPED_STDERR_LOG="$(xml_escape "$STDERR_LOG")"

write_file_atomically "$PLIST_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$ESCAPED_LABEL</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>$ESCAPED_ROOT_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HANDOFF_HISTORY_PATH</key>
    <string>$ESCAPED_HISTORY_PATH</string>
    <key>HANDOFF_WATCH_CONFIG_PATH</key>
    <string>$ESCAPED_WATCH_LIST_PATH</string>
    <key>HANDOFF_HISTORY_STATE_PATH</key>
    <string>$ESCAPED_STATE_PATH</string>
  </dict>
  <key>ProgramArguments</key>
  <array>
    <string>$ESCAPED_NODE_PATH</string>
    <string>$ESCAPED_WATCHER_PATH</string>
  </array>
  <key>StandardOutPath</key>
  <string>$ESCAPED_STDOUT_LOG</string>
  <key>StandardErrorPath</key>
  <string>$ESCAPED_STDERR_LOG</string>
</dict>
</plist>
PLIST

if [ -n "$LEGACY_LABEL" ]; then
  launchctl bootout "gui/$(id -u)/$LEGACY_LABEL" >/dev/null 2>&1 || true
fi
launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
launchctl kickstart -k "gui/$(id -u)/$LABEL"

echo "Installed and started $LABEL"
echo "Plist: $PLIST_PATH"
echo "History: $HISTORY_PATH"
echo "Watch list: $WATCH_LIST_PATH"
