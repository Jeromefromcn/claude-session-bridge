#!/usr/bin/env bash
# Bridge wrapper for the VS Code extension's claudeCode.claudeProcessWrapper hook.
# Invocation shape: csb-wrapper.sh <real-claude> <args...>
# Preserves the existing direnv behavior, then attaches to the local daemon.

__csb_direnv_load="${CSB_DIRENV_LOAD:-$HOME/.claude/direnv-load.sh}"
if [ -r "$__csb_direnv_load" ]; then
  # shellcheck disable=SC1090
  . "$__csb_direnv_load"
fi
unset __csb_direnv_load

# Offline/privacy defaults: no telemetry, auto-update, or nonessential traffic.
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="${CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:-1}"
export DISABLE_TELEMETRY="${DISABLE_TELEMETRY:-1}"
export DISABLE_AUTOUPDATER="${DISABLE_AUTOUPDATER:-1}"

if [ -n "${1:-}" ] && [ -f "$1" ] && [ -x "$1" ]; then
  __csb_real="$1"
  shift
else
  __csb_real="$(command -v claude 2>/dev/null || true)"
fi

if [ -z "${__csb_real:-}" ]; then
  echo "csb-wrapper: claude executable not found" >&2
  exit 127
fi

__csb_script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
__csb_bridge="${CSB_BRIDGE:-$__csb_script_dir/../src/wrapper/bridge.mjs}"

__csb_node="${CSB_NODE:-}"
if [ -z "$__csb_node" ]; then
  if command -v node >/dev/null 2>&1; then
    __csb_node="$(command -v node)"
  elif [ -d "$HOME/.nvm/versions/node" ]; then
    __csb_node="$(ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1)"
  fi
fi

if [ -z "${__csb_node:-}" ] || [ ! -x "$__csb_node" ]; then
  echo "csb-wrapper: node executable not found" >&2
  exit 127
fi

exec "$__csb_node" "$__csb_bridge" "$__csb_real" "$@"
