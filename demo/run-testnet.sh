#!/usr/bin/env bash
# Testnet run: a Router with the real composition and public PKI (trust "mozilla"), Base Sepolia test USDC.
# Real testnet transfers happen: the requester pays the Router, the Router pays the Provider. Testnet assets only.
# The Router can be any checkout and base URL; nothing here is tied to one machine.
#
#   export SUBETHA_ROUTER_DIR=<Router checkout>   SUBETHA_ROUTER_URL=http://127.0.0.1:<port>
#   export SUBETHA_ROUTER_PRINCIPAL=<id>          SUBETHA_ROUTER_TOKEN=<token>
#   export SUBETHA_PAYER_PRIVATE_KEY=<requester testnet key>     # read from the environment only; never printed
#   export SUBETHA_ZKTLS_LAB_DIR=<lab checkout>   SUBETHA_ZKTLS_SRS_DAT=<bn254_g1.dat>
#   export DEMO_PROFILE=<private profile id>
#   export DEMO_API_HOST=provider-x402.subethalabs.com DEMO_API_PATH=/v1/eth/snapshot
#   export DEMO_UPSTREAM_PAY_TO=<the Provider's recipient, from its 402 challenge>
#   demo/run-testnet.sh
#
# Before running, record the payment scope (provider, amounts, number of calls) as the Router's acceptance procedure
# requires. Defaults: upstream <= 0.01 USDC per call, <= 0.012 USDC per call to the Router, <= 0.03 USDC in total.
set -euo pipefail
if [ "${DEMO_NETWORK:-eip155:84532}" != "eip155:84532" ]; then
  echo "run-testnet.sh only runs on Base Sepolia (eip155:84532)" >&2; exit 2
fi
export DEMO_TRUST="mozilla"
export DEMO_EVIDENCE_NAME="${DEMO_EVIDENCE_NAME:-testnet}"
exec "$(cd "$(dirname "$0")" && pwd)/run-demo.sh"
