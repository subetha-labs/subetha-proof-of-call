# Demo video script (target 3 minutes; limit 2–4)

Narrated by the author (no synthetic voice). Screen recording at 720p or higher, real time, not sped up. Two terminals side by side: **left = requester (A)**, **right = worker (B)**. Font large enough to read.

Before recording: the Router is running with a private profile; both terminals have their variables set (see `demo/README.md`); the proof step takes a few seconds — do not cut it.

| Time | Screen | Say |
|---|---|---|
| 0:00–0:20 | Title card or the README top | "When one agent hires another, it hands over money and hopes. SubEtha Proof of Call lets an agent say: use *this* paid API, spend at most *this* much — and afterwards check, without taking the worker's word, that the API was really called." |
| 0:20–0:40 | `docs/ARCHITECTURE.md` roles table | "Agent A is the requester, agent B the worker. A pays through the SubEtha Router, which existed before this hackathon, with its zkTLS Verifier. What we built this weekend is the layer between the agents: the mandate, the hand-off, and the verdict. A's keys never go to B." |
| 0:40–1:00 | Left: `requester mandate …` and `requester task …` | "A writes a mandate: one allowed API, a cap per call, a total cap, three calls, fifteen minutes. And a task for B." |
| 1:00–1:20 | Left: `requester plan-call --api GET:not-allowed.example.com/…` → `refused before any payment: api_not_allowed` | "First, a call to an API that is *not* in the mandate. It is refused before anything is signed. The Router never sees a payment." |
| 1:20–1:50 | Left: `requester plan-call` → disclosures, `handedOver: true`; then `ls` of the hand-off directory | "Now the allowed call. A gets a quote from the Router, checks it against the mandate, and only then signs the payment. The Router issues one payment credential for the API and starts a Verifier. What A hands to B is this directory: the order with that one credential, the Verifier address, and deadlines. No wallet key, no Router login." |
| 1:50–2:20 | Right: `worker work --call 1` (session, then proof) → report line | "B runs the API call under the Verifier and produces a proof. B does read the response — it needs it for the job — and writes its one-line report." |
| 2:20–2:50 | Left: `requester verify --call 1` → `verified: true`, `router` checks, `local.decryptOk`, `referencesResponse: true`, tx references | "A does not ask B whether it worked. A asks the Router, and decrypts the proven response with its own key. Verified: this intent, this host and path, status 200 — and the report points at exactly that response. These are the two testnet transactions." |
| 2:50–3:20 | Left: `plan-call`; right: `worker work --call 2 --skip-api`; left: `verify --call 2` → `verified: false (no_bundle)`; `requester ledger` | "And a worker that skips the API and just writes a report? Unverified. The money for that call is still counted as spent — there are no refunds — but A knows not to accept the work." |
| 3:20–3:40 | `nonClaims` in the verdict, then the README status table | "What this does not prove is printed with every verdict: not the quality of the work, not that B used no other API. And today A and B must run on the same machine as the Router. Everything is on testnets. Thank you." |

Keep on screen at least once: a refused call, a verified verdict, and an unverified verdict. Do not show any terminal with environment variables printed.

## Commands on screen

Names as they are now: the project is **SubEtha Proof of Call**, the tools are `npm run requester -- …` and `npm run worker -- …`, and the shared directory is `AGENT_HANDOFF_DIR` (the requester also has `AGENT_REQUESTER_HOME`, the worker `AGENT_WORKER_HOME`). Set the variables before recording, off camera.

| Row | Terminal | Command |
|---|---|---|
| 0:40 | left | `npm run requester -- mandate --task demo-1 --worker agent-b --profile "$DEMO_PROFILE" --api "GET:${DEMO_API_HOST}${DEMO_API_PATH}" … --upstream-max 1000 --per-call-max 2000 --total-max 6000 --max-calls 3 --ttl-seconds 900` (full line in `demo/README.md`), then `npm run requester -- task --instruction "…"` |
| 1:00 | left | `npm run requester -- plan-call --api "GET:not-allowed.example.com/v1/anything"` |
| 1:20 | left | `npm run requester -- plan-call`, then `ls "$AGENT_HANDOFF_DIR"` |
| 1:50 | right | `npm run worker -- work --call 1` |
| 2:20 | left | `npm run requester -- verify --call 1` |
| 2:50 | left, right, left | `npm run requester -- plan-call` / `npm run worker -- work --call 2 --skip-api` / `npm run requester -- verify --call 2`, then `npm run requester -- ledger` |

A dry run without narration is one command, `demo/run-testnet.sh`; it prints the same steps in one terminal. Use it to rehearse, and record the two-terminal version.

## Values that worked on testnet (2026-12-04)

The latest full run of this sequence is `evidence/testnet-full-20261204T040842Z.json` (refused call, verified call, unverified call; about 30 s of machine time in total). The run recorded in `evidence/testnet-20261204-proof-of-call.json` used the third-party test API `GET https://tollbooth-hello-testnet.sjwilliams8.workers.dev/hello` (0.001 USDC) with `--upstream-max 1000 --per-call-max 2000 --total-max 6000 --max-calls 3`. Each call costs the requester 0.002 test USDC, including the cheating-worker call.

Timings to plan the recording around: `plan-call` about 4 s, `work` about 5 s, `verify` about 4 s. After the cheating-worker call the Router keeps the session open until its deadline (3 minutes); `verify --call 2` already prints `unverified (no_bundle)` before that, so there is no need to wait on camera.

Check before recording: the requester's test wallet holds at least 0.004 test USDC on Base Sepolia for the two paid calls.
