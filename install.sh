#!/usr/bin/env bash
# Install the orbit CLI without a package registry: a tiny wrapper in ~/.local/bin.
#
# The wrapper used to be `exec node .../orbit.mjs`, which resolves `node` through the
# PATH of whoever runs it. Ubuntu 24.04 ships Node 18 at /usr/bin/node while the CLI
# declares Node >=22.12.0, so the command could install cleanly and then fail (or run
# on an interpreter nobody chose) depending on which shell it was run from. Resolve a
# Node that actually satisfies the engine requirement here, pin its absolute path in
# the wrapper, and say which one was chosen. ORBIT_NODE_BIN overrides the search;
# ORBIT_BIN_DIR overrides where the command is written.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="${ORBIT_BIN_DIR:-$HOME/.local/bin}"
NODE_MIN_MAJOR=22
NODE_MIN_MINOR=12
NODE_SEEN=()

node_version() { # "major.minor.patch", or nothing when the candidate is not node
  "$1" -p 'process.versions.node' 2>/dev/null | head -n 1
}

node_ok() {
  local v="$1" major minor rest
  major="${v%%.*}"
  rest="${v#*.}"
  minor="${rest%%.*}"
  case "$major" in ''|*[!0-9]*) return 1 ;; esac
  case "$minor" in ''|*[!0-9]*) minor=0 ;; esac
  [ "$major" -gt "$NODE_MIN_MAJOR" ] && return 0
  [ "$major" -eq "$NODE_MIN_MAJOR" ] && [ "$minor" -ge "$NODE_MIN_MINOR" ]
}

find_node() {
  local cand version
  if [ -n "${ORBIT_NODE_BIN:-}" ]; then
    [ -x "$ORBIT_NODE_BIN" ] || return 1
    version="$(node_version "$ORBIT_NODE_BIN")"
    [ -n "$version" ] && node_ok "$version" || return 1
    echo "$ORBIT_NODE_BIN"; return 0
  fi
  for cand in \
    "$(command -v node 2>/dev/null)" \
    "$HOME/.local/bin/node" \
    "$HOME/.npm-global/bin/node" \
    "$HOME"/.hermes/tools/node*/bin/node \
    "$HOME"/.nvm/versions/node/*/bin/node \
    "/usr/local/bin/node" \
    "/usr/bin/node"; do
    [ -n "$cand" ] && [ -x "$cand" ] || continue
    version="$(node_version "$cand")"
    if [ -n "$version" ] && node_ok "$version"; then
      echo "$cand"; return 0
    fi
    [ -n "$version" ] && NODE_SEEN+=("$cand (v$version)")
  done
  return 1
}

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  if [ -n "${ORBIT_NODE_BIN:-}" ]; then
    echo "ORBIT_NODE_BIN=$ORBIT_NODE_BIN is not a Node ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR}+ binary." >&2
  elif [ "${#NODE_SEEN[@]}" -gt 0 ]; then
    echo "The orbit CLI needs Node ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR}+, but only these were found: ${NODE_SEEN[*]}" >&2
  else
    echo "The orbit CLI needs Node ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR}+ and no node was found." >&2
  fi
  echo "Install Node ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR}+ (nodejs.org or nvm) and re-run, or set" >&2
  echo "ORBIT_NODE_BIN=/absolute/path/to/node. Nothing was installed." >&2
  exit 1
fi
NODE_VERSION="$(node_version "$NODE_BIN")"

mkdir -p "$BIN"
printf '#!/bin/sh\nexec "%s" "%s/src/orbit.mjs" "$@"\n' "$NODE_BIN" "$DIR" > "$BIN/orbit"
chmod +x "$BIN/orbit"
echo "installed $BIN/orbit -> $DIR/src/orbit.mjs (node $NODE_VERSION at $NODE_BIN)"

if ! "$BIN/orbit" --version >/dev/null 2>&1; then
  echo "the wrapper did not start: $NODE_BIN could not run $DIR/src/orbit.mjs" >&2
  exit 1
fi

case ":$PATH:" in
  *":$BIN:"*) echo "run it as: orbit --help" ;;
  *) echo "note: $BIN is not on PATH; run it as $BIN/orbit or add $BIN to PATH" ;;
esac
