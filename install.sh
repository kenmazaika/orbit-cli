#!/usr/bin/env bash
# Install the orbit CLI without a package registry: symlink into ~/.local/bin.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="${ORBIT_BIN_DIR:-$HOME/.local/bin}"
mkdir -p "$BIN"
printf '#!/bin/sh\nexec node "%s/src/orbit.mjs" "$@"\n' "$DIR" > "$BIN/orbit"
chmod +x "$BIN/orbit"
echo "installed $BIN/orbit -> $DIR/src/orbit.mjs"
case ":$PATH:" in *":$BIN:"*) ;; *) echo "note: add $BIN to PATH";; esac
