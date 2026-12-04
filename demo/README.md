# demo/

The end-to-end demo: a requester agent (A) hires a worker agent (B) for one paid API call and verifies it afterwards.

Real keys never go in this directory. Everything secret is read from the environment and never printed.

## What you need

| Thing | Variable |
|---|---|
| A local SubEtha Router checkout with its dependencies installed (pre-existing work) | `SUBETHA_ROUTER_DIR` |
| A **running** Router with a private (zkTLS) profile, on the same host | `SUBETHA_ROUTER_URL`, `SUBETHA_ROUTER_PRINCIPAL`, `SUBETHA_ROUTER_TOKEN` |
| The zkTLS lab binary and SRS file (pre-existing work) | `SUBETHA_ZKTLS_LAB_DIR` or `SUBETHA_ZKTLS_DELIVERY_BIN`, and `SUBETHA_ZKTLS_SRS_DAT` |
| The requester's funding key (testnet only) | `SUBETHA_PAYER_PRIVATE_KEY` — **requester only** |
| The API and the Router profile | `DEMO_PROFILE`, `DEMO_API_HOST`, `DEMO_API_PATH`, `DEMO_UPSTREAM_PAY_TO` |

Optional: `DEMO_UPSTREAM_MAX` (default `10000` = 0.01 USDC), `DEMO_PER_CALL_MAX` (`12000`), `DEMO_TOTAL_MAX` (`30000`), `DEMO_RUN_DIR`, `DEMO_SECOND_CALL=0` to skip the cheating-worker call.

The Router, the requester and the worker must run on the **same host**: the Router's Verifier listens on loopback only.

The API must be a public GET whose paid response is `200 OK` with a `Content-Length`, a body of at most 704 bytes, over TLS 1.2. Those limits come from the pre-existing zkTLS proof system.

## One command

```sh
demo/run-local.sh      # synthetic: the Router trusts the lab's fixture CA; no funds move
demo/run-testnet.sh    # Base Sepolia test USDC, public PKI; real testnet transfers
```

Both run the same steps ([run-demo.sh](run-demo.sh)) and write the verdicts and the budget summary to `evidence/`. The script starts the worker with an **empty environment** except the two lab variables, so the worker process has no Router credentials and no funding key.

The steps below were run by hand on Base Sepolia on 2026-12-04 (see `evidence/testnet-20261204-proof-of-call.json`). `run-demo.sh` wraps the same commands. The launcher `demo/run-testnet.sh` was run end to end on Base Sepolia on 2026-12-04 with `DEMO_SECOND_CALL=0` and only `SUBETHA_ZKTLS_LAB_DIR` set for the lab (see `evidence/testnet-rerun-20261204T033448Z.json`); the full sequence with the cheating-worker branch ran afterwards (`evidence/testnet-full-20261204T040842Z.json`). The launcher also ran with the lab binary given through `SUBETHA_ZKTLS_DELIVERY_BIN` instead of `SUBETHA_ZKTLS_LAB_DIR` (`evidence/testnet-explicit-bin-20261204T051026Z.json`) and against the own provider `provider-x402-base.subethalabs.com` (`evidence/testnet-own-provider-20261204T051146Z.json`). `demo/run-local.sh` has not been run: the synthetic Router it needs is the Router repository's wire-test setup (fixture CA, synthetic facilitator, local Provider), which this repository does not package.

### What the testnet run needs besides the variables

- A Router started with the real composition, a private profile for the API (for the third-party test API used in the evidence: upstream at most `1000`, flat fee `1000`, so `--upstream-max 1000 --per-call-max 2000`), TLS mode proxy, and an inbound x402 facilitator that can settle on Base Sepolia. On 2026-12-04 the public `x402.org` facilitator had no gas on Base Sepolia; the run used `https://facilitator.payai.network` (`ROUTER_X402_INBOUND_FACILITATOR_URL` of the Router).
- Test USDC on Base Sepolia in the requester's wallet (each call here costs `2000` atomic = 0.002 USDC) and in the Router's outbound wallet. No ETH is needed in either: facilitators pay the gas.
- Expected timings: `plan-call` about 4 s, `work` about 5 s (session 1–2 s, proof 1–2 s), `verify` about 4 s. The worker must start within the Router's session deadline (180 s after the hand-off, printed as `sessionBy`).
- A cheating-worker call is not free: the requester's payment to the Router settles, and the Router closes the session as `unknown (private_session_timeout)` at the deadline.

## Two terminals (what the video shows)

Set the variables above in the **requester** terminal. In the **worker** terminal set only the lab variables.

Both terminals:

```sh
export AGENT_HANDOFF_DIR=$PWD/runtime/demo/handoff
```

**Terminal 1 — requester (A)**

```sh
export AGENT_REQUESTER_HOME=$PWD/runtime/demo/requester

# 1. The mandate: one allowed API, 0.012 USDC per call, 0.03 USDC in total, 3 calls, 15 minutes.
npm run requester -- mandate --task demo-1 --worker agent-b --profile "$DEMO_PROFILE" \
  --api "GET:${DEMO_API_HOST}${DEMO_API_PATH}" \
  --inbound-network eip155:84532 --inbound-asset 0x036CbD53842c5426634e7929541eC2318f3dCF7e \
  --upstream-network eip155:84532 --upstream-asset 0x036CbD53842c5426634e7929541eC2318f3dCF7e \
  --upstream-pay-to "$DEMO_UPSTREAM_PAY_TO" --upstream-max 10000 \
  --per-call-max 12000 --total-max 30000 --max-calls 3 --ttl-seconds 900
npm run requester -- task --instruction "Get the ETH reference price from the specified API and report it in one line."

# 2. A call to an API outside the mandate: refused before any payment.
npm run requester -- plan-call --api "GET:not-allowed.example.com/v1/anything"

# 3. The allowed call: quote, mandate check, pay the Router, hand off.
npm run requester -- plan-call
```

**Terminal 2 — worker (B)**

```sh
export AGENT_WORKER_HOME=$PWD/runtime/demo/worker
npm run worker -- work --call 1
```

**Terminal 1 — requester (A)**

```sh
# 4. Verify: the Router's verdict AND the requester's own decryption.
npm run requester -- verify --call 1
```

Then the cheating worker:

```sh
npm run requester -- plan-call                 # terminal 1
npm run worker -- work --call 2 --skip-api     # terminal 2: a report, no API call, no proof
npm run requester -- verify --call 2           # terminal 1: unverified (no_bundle)
npm run requester -- ledger                    # both calls count as spent; one is verified
```

## What each step proves

| Step | Shown |
|---|---|
| 2 | The mandate stops a call to another API **before** anything is signed; the Router receives no purchase |
| 3 | The requester signs one payment for one specific order; the hand-off directory contains only the final order (with one bearer payment header), the Verifier address and deadlines |
| 4 | `verified: true` needs the Router's `delivered_private` for *this* intent, target and request line **and** the requester's local decryption with its own key; the report's digest matches the decrypted response |
| cheating worker | A report without a proof is not accepted; the amount still counts as spent |

## Preflight

`npx tsx demo/preflight.ts <scratch dir>` checks, without a Router process and without funds, that the lab binary accepts the task-bound order id and that the Router checkout's modules load.

With `--live` (what `demo/run-testnet.sh` runs first) it also checks the preconditions of a testnet run and prints `GO` or `NO-GO` with the reason: the Router answers and lists the profile, the API answers 402 to the mandated recipient within the cap, the requester's balance covers a run, the clock agrees with the API's, and (when `DEMO_ROUTER_OUTBOUND_ADDRESS` and `DEMO_INBOUND_FACILITATOR_URL` are set) the Router's sending balance and the inbound facilitator. All of it is reads; nothing is paid.

A Router limits how often it can be called (3 quotes a minute and 2 zkTLS sessions at a time by default), so a run started right after another one is refused in the middle. The launcher notes its own usage and waits before starting when needed. The measured timings, every failure mode and the recording-day checklist are in [RELIABILITY.md](RELIABILITY.md).
