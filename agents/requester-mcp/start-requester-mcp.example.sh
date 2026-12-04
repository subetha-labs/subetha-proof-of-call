#!/bin/sh
# Example start script for the requester agent tools. Copy it outside the repository, fill in the paths, and give
# the copy to `claude mcp add proof-of-call-requester -- /path/to/your-copy.sh`.
#
# Secrets are read from files into the environment of this process only. Nothing is printed: standard output
# belongs to the MCP protocol.
set -eu

REPO=/path/to/subetha-proof-of-call          # this repository
SECRETS=/path/to/private-directory            # files readable only by you (chmod 600)

export SUBETHA_ROUTER_DIR=/path/to/subetha-router
export SUBETHA_ROUTER_URL=http://127.0.0.1:8510
export SUBETHA_ROUTER_PRINCIPAL=your-principal-id
SUBETHA_ROUTER_TOKEN=$(cat "$SECRETS/router-principal.token")
SUBETHA_PAYER_PRIVATE_KEY=$(cat "$SECRETS/requester-testnet.key")
export SUBETHA_ROUTER_TOKEN SUBETHA_PAYER_PRIVATE_KEY

export SUBETHA_ZKTLS_DELIVERY_BIN=/path/to/delivery
export SUBETHA_ZKTLS_SRS_DAT=/path/to/bn254_g1.dat

export REQUESTER_PROVIDERS_FILE="$REPO/agents/requester-mcp/providers.example.json"
export REQUESTER_DATA_DIR=/path/to/requester-data   # one server at a time; holds the record of committed hires
export REQUESTER_MAX_TOTAL_ATOMIC=60000             # 0.06 test USDC for all hires of this data directory
export REQUESTER_MAX_PER_CALL_ATOMIC=12000

cd "$REPO"
exec npm run --silent requester-mcp
