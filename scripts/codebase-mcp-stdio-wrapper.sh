#!/usr/bin/env bash
set -euo pipefail

# codebase-mcp CLI prints a startup banner to stdout, which breaks stdio MCP.
# Resolve the installed package path and launch the real stdio entrypoint directly.
codebase_bin="${CODEBASE_MCP_BIN:-$(command -v codebase-mcp || true)}"

if [[ -z "$codebase_bin" ]]; then
  echo "codebase-mcp executable not found in PATH" >&2
  exit 1
fi

codebase_real="$(readlink -f "$codebase_bin")"
codebase_root="$(cd "$(dirname "$codebase_real")/.." && pwd)"

exec node "$codebase_root/dist/tools/codebase.js"
