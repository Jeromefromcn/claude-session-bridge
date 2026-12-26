#!/usr/bin/env bash
# Phase 0 logging wrapper for the VS Code extension's claudeProcessWrapper hook.
# Invocation shape: csb-logging-wrapper.sh <real-claude> <args...>
# Preserves the existing direnv behavior, then delegates to the Node proxy.

# Existing direnv wrapper behavior: load the project direnv environment.
__csb_direnv_load="${CSB_DIRENV_LOAD:-$HOME/.claude/direnv-load.sh}"
if [ -r "$__csb_direnv_load" ]; then
  # shellcheck disable=SC1090
  . "$__csb_direnv_load"
fi
unset __csb_direnv_load

# Existing wrapper shape: $1 is the bundled claude path when resolvable.
# If the extension passes a CLI flag instead, fall back to claude on PATH.
if [ -n "${1:-}" ] && [ -f "$1" ] && [ -x "$1" ]; then
  __csb_real="$1"
  shift
else
  __csb_real="$(command -v claude 2>/dev/null || true)"
fi

if [ -z "${__csb_real:-}" ]; then
  echo "csb-logging-wrapper: claude executable not found" >&2
  exit 127
fi

__csb_script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
__csb_proxy="${CSB_LOGGING_PROXY:-$__csb_script_dir/../src/spike/logging-proxy.mjs}"

__csb_node="${CSB_NODE:-}"
if [ -z "$__csb_node" ]; then
  if command -v node >/dev/null 2>&1; then
    __csb_node="$(command -v node)"
  elif [ -d "$HOME/.nvm/versions/node" ]; then
    __csb_node="$(ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1)"
  fi
fi

if [ -z "${__csb_node:-}" ] || [ ! -x "$__csb_node" ]; then
  echo "csb-logging-wrapper: node executable not found" >&2
  exit 127
fi

exec "$__csb_node" "$__csb_proxy" "$__csb_real" "$@"
