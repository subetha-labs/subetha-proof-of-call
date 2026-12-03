#!/usr/bin/env bash
# Shared body of the demo. Sourced by run-local.sh and run-testnet.sh after they set DEMO_TRUST and check the
# environment. Reads every location and credential from the environment; prints no secret.
#
# The script plays both roles in sequence so one terminal is enough for an unattended run. For the two-terminal
# walkthrough (requester in one, worker in the other) run the same commands by hand: see demo/README.md.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/.." && pwd)"
cd "$repo"

: "${SUBETHA_ROUTER_DIR:?set SUBETHA_ROUTER_DIR (local SubEtha Router checkout)}"
: "${SUBETHA_ROUTER_URL:?set SUBETHA_ROUTER_URL (the running Router, e.g. http://127.0.0.1:8402)}"
: "${SUBETHA_ROUTER_PRINCIPAL:?set SUBETHA_ROUTER_PRINCIPAL}"
: "${SUBETHA_ROUTER_TOKEN:?set SUBETHA_ROUTER_TOKEN}"
: "${SUBETHA_PAYER_PRIVATE_KEY:?set SUBETHA_PAYER_PRIVATE_KEY (requester funding key; testnet only)}"
: "${SUBETHA_ZKTLS_SRS_DAT:?set SUBETHA_ZKTLS_SRS_DAT}"
if [ -z "${SUBETHA_ZKTLS_DELIVERY_BIN:-}" ] && [ -z "${SUBETHA_ZKTLS_LAB_DIR:-}" ]; then
  echo "set SUBETHA_ZKTLS_DELIVERY_BIN or SUBETHA_ZKTLS_LAB_DIR" >&2; exit 2
fi
: "${DEMO_PROFILE:?set DEMO_PROFILE (the Router's private profile id)}"
: "${DEMO_API_HOST:?set DEMO_API_HOST}"
: "${DEMO_API_PATH:?set DEMO_API_PATH}"
: "${DEMO_UPSTREAM_PAY_TO:?set DEMO_UPSTREAM_PAY_TO (the Provider's recipient address)}"

usdc="0x036CbD53842c5426634e7929541eC2318f3dCF7e"          # Base Sepolia test USDC (public constant)
network="${DEMO_NETWORK:-eip155:84532}"
asset="${DEMO_ASSET:-$usdc}"
upstream_max="${DEMO_UPSTREAM_MAX:-10000}"                  # 0.01 USDC
per_call="${DEMO_PER_CALL_MAX:-12000}"                      # upstream + Router fee
total="${DEMO_TOTAL_MAX:-30000}"
run="${DEMO_RUN_DIR:-$repo/runtime/demo-$(date -u +%Y%m%dT%H%M%SZ)}"
task="demo-$(date -u +%H%M%S)"

mkdir -p "$run"; chmod 700 "$run"
export DELEGATE_REQUESTER_HOME="$run/requester"
export DELEGATE_WORKER_HOME="$run/worker"
export DELEGATE_HANDOFF_DIR="$run/handoff"

requester() { npx tsx agents/requester/src/cli.ts "$@"; }
# The worker gets ONLY the lab variables: no Router credentials, no funding key.
worker() {
  env -i PATH="$PATH" HOME="$HOME" \
    SUBETHA_ZKTLS_DELIVERY_BIN="${SUBETHA_ZKTLS_DELIVERY_BIN:-}" SUBETHA_ZKTLS_LAB_DIR="${SUBETHA_ZKTLS_LAB_DIR:-}" SUBETHA_ZKTLS_SRS_DAT="$SUBETHA_ZKTLS_SRS_DAT" \
    DELEGATE_WORKER_HOME="$DELEGATE_WORKER_HOME" DELEGATE_HANDOFF_DIR="$DELEGATE_HANDOFF_DIR" \
    npx tsx agents/worker/src/cli.ts "$@"
}
step() { printf '\n=== %s ===\n' "$1" >&2; }

step "0. preflight (no payment)"
npx tsx demo/preflight.ts "$run/preflight"

step "1. requester: create the mandate (allowed API, caps, expiry)"
requester mandate --task "$task" --worker agent-b --profile "$DEMO_PROFILE" \
  --api "GET:${DEMO_API_HOST}${DEMO_API_PATH}" \
  --inbound-network "$network" --inbound-asset "$asset" \
  --upstream-network "$network" --upstream-asset "$asset" --upstream-pay-to "$DEMO_UPSTREAM_PAY_TO" --upstream-max "$upstream_max" \
  --per-call-max "$per_call" --total-max "$total" --max-calls 3 --ttl-seconds 900
requester task --instruction "Get the reference value from the specified API and report it in one line."

step "2. requester: a call to an API OUTSIDE the mandate is refused before any payment"
if requester plan-call --trust "$DEMO_TRUST" --api "GET:not-allowed.example.com/v1/anything"; then
  echo "unexpected: the out-of-mandate call was not refused" >&2; exit 1
fi

step "3. requester: plan the allowed call (quote, mandate check, pay the Router, hand off)"
requester plan-call --trust "$DEMO_TRUST"

step "4. worker: run the call under the Router's Verifier and return the proof bundle + report"
worker work --call 1

step "5. requester: verify (Router verdict + own decryption)"
requester verify --call 1 | tee "$run/verdict-call-1.json"

if [ "${DEMO_SECOND_CALL:-1}" = "1" ]; then
  step "6. requester: plan a second call; the worker returns a report WITHOUT calling the API"
  requester plan-call --trust "$DEMO_TRUST"
  worker work --call 2 --skip-api
  step "7. requester: verify the second call -> unverified (no bundle); the amount still counts as spent"
  requester verify --call 2 | tee "$run/verdict-call-2.json" || true
fi

step "8. requester: budget summary"
requester ledger | tee "$run/ledger-summary.json"

# Evidence for the repository: verdicts and the ledger summary only (no keys, no ownerKey, no bearer, no order preimage).
mkdir -p "$repo/evidence"
out="$repo/evidence/${DEMO_EVIDENCE_NAME:-demo}-$(date -u +%Y%m%dT%H%M%SZ).json"
node -e '
  const fs = require("fs"); const dir = process.argv[1];
  const read = (f) => { try { return JSON.parse(fs.readFileSync(dir + "/" + f, "utf8")); } catch { return null; } };
  const strip = (v) => v && v.verdict ? v.verdict : v;
  process.stdout.write(JSON.stringify({ trust: process.argv[2], api: process.argv[3], call1: strip(read("verdict-call-1.json")), call2: strip(read("verdict-call-2.json")), ledger: read("ledger-summary.json") }, null, 2) + "\n");
' "$run" "$DEMO_TRUST" "GET https://${DEMO_API_HOST}${DEMO_API_PATH}" > "$out"
echo "evidence written: ${out#$repo/}" >&2
