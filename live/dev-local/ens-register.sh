#!/bin/sh
# LOCAL DEVELOPMENT: registers ONE NEW subname of subetha-agents.eth on Ethereum Sepolia for the local worker and sets
# its records. A thin wrapper: the whole workflow (the unowned check, both calldatas, the two transactions) is in
# live/dev-local/ens-send.ts, which never modifies an existing name.
#
#   live/dev-local/ens-register.sh plan  [label] [endpoint]   # reads and simulates; sends NOTHING (the default)
#   live/dev-local/ens-register.sh send  [label] [endpoint]   # sends the two transactions from the ENS manager (testnet)
#
#   label     default worker-local            -> worker-local.subetha-agents.eth
#   endpoint  default <run dir>/tunnel.url + /mcp  (must equal the worker's WORKER_ENDPOINT exactly)
#
# Environment: ENS_RPC_URL (default a public Sepolia RPC; the chain id is checked), ENS_MANAGER_KEY_FILE (send only;
# a path, read only inside ens-send.ts), WORKER_ADDRESS (the worker signer, = the worker's WORKER_EXPECTED_ADDRESS).
# Sepolia ETH is spent on gas only; a subname has no fee.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
# The same run dir default as run.sh.
TMP_BASE=${TMPDIR:-/tmp}
RUN=${DEV_LOCAL_RUN:-${TMP_BASE%/}/subetha-poc-dev-local}
MODE=${1:-plan}
LABEL=${2:-worker-local}
ENDPOINT=${3:-}
if [ -z "$ENDPOINT" ]; then
  [ -f "$RUN/tunnel.url" ] || { echo "no endpoint given and no $RUN/tunnel.url"; exit 2; }
  ENDPOINT="$(cat "$RUN/tunnel.url")/mcp"
fi
RPC=${ENS_RPC_URL:-https://ethereum-sepolia-rpc.publicnode.com}
WORKER_ADDRESS=${WORKER_ADDRESS:-0x3b206324A6237Ed7Dc5CA6F6694Bc7f895c49Bb3}   # the local worker signer of 2026-12-06

case "$MODE" in
  plan) exec "$REPO/node_modules/.bin/tsx" "$HERE/ens-send.ts" --plan "$LABEL" "$WORKER_ADDRESS" "$ENDPOINT" "$RPC" ;;
  send) exec "$REPO/node_modules/.bin/tsx" "$HERE/ens-send.ts" --send "$LABEL" "$WORKER_ADDRESS" "$ENDPOINT" "$RPC" "${ENS_MANAGER_KEY_FILE:-$HOME/.subetha-secrets/ens-manager.json}" ;;
  *) echo "mode must be plan or send"; exit 2 ;;
esac
