#!/usr/bin/env bash
# Synthetic run: a local Router whose Verifier trusts the lab's fixture CA, a synthetic inbound facilitator and a
# local Provider fixture. No funds move. Evidence from this run is SYNTHETIC and does not stand in for public PKI.
#
# You start the Router and its fixtures yourself (the Router repository's private-purchase wire fixtures), then:
#
#   export SUBETHA_ROUTER_DIR=<Router checkout>   SUBETHA_ROUTER_URL=http://127.0.0.1:<port>
#   export SUBETHA_ROUTER_PRINCIPAL=<id>          SUBETHA_ROUTER_TOKEN=<token>
#   export SUBETHA_PAYER_PRIVATE_KEY=<throwaway test key>
#   export SUBETHA_ZKTLS_LAB_DIR=<lab checkout>   SUBETHA_ZKTLS_SRS_DAT=<bn254_g1.dat>
#   export DEMO_PROFILE=<private profile id> DEMO_API_HOST=<fixture host> DEMO_API_PATH=<path> DEMO_UPSTREAM_PAY_TO=<address>
#   demo/run-local.sh
set -euo pipefail
export DEMO_TRUST="lab-fixture-ca"
export DEMO_EVIDENCE_NAME="${DEMO_EVIDENCE_NAME:-synthetic}"
exec "$(cd "$(dirname "$0")" && pwd)/run-demo.sh"
