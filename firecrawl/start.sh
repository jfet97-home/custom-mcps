#!/bin/bash
set -euo pipefail

stop() {
  trap - EXIT INT TERM
  kill -TERM "$local_pid" "$mcp_pid" 2>/dev/null || true
  wait "$local_pid" "$mcp_pid" 2>/dev/null || true
}

firecrawl-local serve --host 127.0.0.1 --port 3002 &
local_pid=$!
node /opt/firecrawl/node_modules/firecrawl-mcp/dist/index.js &
mcp_pid=$!

trap stop EXIT
trap 'exit 0' INT TERM
wait -n "$local_pid" "$mcp_pid"
exit 1
