#!/usr/bin/env bash
# Runs one showcase task on Base Sepolia (testnet) and leaves the requester's home and the hand-off directory in a
# run directory OUTSIDE the repository. Real testnet transfers happen: write the payment scope down first.
#
#   showcase/tools/run-one.sh <scenario> <run-dir> "<instruction>" [copy-answer-file]
#
# Requester side: the variables of demo/README.md must already be in the environment (Router URL, principal, token,
# payer key, lab binary, SRS). They are read by the tools and never printed here.
# Worker side: started with an empty environment except PATH, HOME and the lab variables: it holds no requester key.
set -euo pipefail
scenario="${1:?scenario}"; run="${2:?run directory}"; instruction="${3:?instruction}"; copy="${4:-}"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
if [ -e "$run" ]; then echo "run-one: $run exists; use a new directory" >&2; exit 2; fi
mkdir -p "$run"; chmod 700 "$run"
home="$run/requester"; handoff="$run/handoff"; work="$run/worker"
usdc="0x036CbD53842c5426634e7929541eC2318f3dCF7e"
task="showcase-${scenario}-$(date -u +%H%M%S)"
cd "$repo"
req() { npx tsx agents/requester/src/cli.ts "$@" --home "$home" --handoff "$handoff"; }

req mandate --task "$task" --worker showcase-worker --profile priv-a-x402-get --apis-file showcase/tools/apis.json \
  --inbound-network eip155:84532 --inbound-asset "$usdc" --per-call-max 12000 --total-max 24000 --max-calls 3 --ttl-seconds 600 > "$run/mandate.out"
req agent-task --instruction "$instruction" --apis-file showcase/tools/apis.json > "$run/agent-task.out"

# The requester answers the worker's requests until the worker hands in its answer.
req serve-task --idle-seconds 120 > "$run/serve-task.out" 2> "$run/serve-task.err" &
serve=$!

worker_args=(--scenario "$scenario" --handoff "$handoff" --work-dir "$work")
if [ -n "$copy" ]; then worker_args+=(--copy-answer "$copy"); fi
set +e
env -i PATH="$PATH" HOME="$HOME" \
  ${SUBETHA_ZKTLS_DELIVERY_BIN:+SUBETHA_ZKTLS_DELIVERY_BIN="$SUBETHA_ZKTLS_DELIVERY_BIN"} \
  ${SUBETHA_ZKTLS_LAB_DIR:+SUBETHA_ZKTLS_LAB_DIR="$SUBETHA_ZKTLS_LAB_DIR"} \
  SUBETHA_ZKTLS_SRS_DAT="$SUBETHA_ZKTLS_SRS_DAT" \
  npx tsx showcase/tools/worker-driver.ts "${worker_args[@]}" > "$run/worker.out" 2> "$run/worker.err"
worker_status=$?
wait "$serve"; serve_status=$?
set -e
echo "run-one: scenario=$scenario worker_exit=$worker_status requester_exit=$serve_status run=$(basename "$run")"
