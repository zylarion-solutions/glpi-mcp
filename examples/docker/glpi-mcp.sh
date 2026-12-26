#!/bin/sh
# Starts glpi-mcp over stdio in a throwaway container on GLPI's Docker network.
# No port is opened and nothing keeps running. Tokens come from .env (chmod 600) next to this script.
set -eu
dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
exec docker run -i --rm \
  --network "${GLPI_MCP_NETWORK:-glpi-net}" \
  --env-file "$dir/.env" -e MCP_TRANSPORT=stdio \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --memory 256m --pids-limit 64 \
  "${GLPI_MCP_IMAGE:-glpi-mcp}"
