# Demo video script (planned 3:39; limit 2:00–4:00)

Rules of the event (read on the official details page on 2026-12-04): 2 to 4 minutes (an upload outside that range is rejected), 720p or higher, the author's own voice (no text-to-speech or AI voice, no music with text instead of talking), not filmed with a phone, never sped up to fit the limit. Unnecessary waiting may be cut in editing. The self-introduction stays under 20 seconds, and a slide carries at most four points.

How it is made: the screen is recorded silently in real time, the narration is recorded separately in the author's own voice, and the two are put together. A wait may be cut and a finished frame may be held; nothing is sped up. English subtitles follow the recorded voice. The steps are in [video/RECORDING.ja.md](video/RECORDING.ja.md); the lines to read, with a Japanese gloss, are in [video/NARRATION.md](video/NARRATION.md).

## Scenes

Cards are `video/cards/C1.png` … `C5.png` (source: `video/cards.html`). Terminal scenes use two terminals side by side: left = **requester**, right = **worker**. Times are planned from the word counts at the author's measured reading pace (about 1.95 words per second) and from the rehearsal in [video/REHEARSAL.md](video/REHEARSAL.md); the recorded voice decides the final times.

Criteria: T = Technicality, O = Originality, P = Practicality, U = Usability, W = WOW.

| # | Time | Screen | Say | Helps |
|---|---|---|---|---|
| C1 | 0:00–0:04 | Card 1: title | "This is SubEtha Proof of Call." | — |
| C2 | 0:04–0:21 | Card 2: the problem | "AI agents are starting to hire other agents. Today, that means handing over money and trusting a report. Did the worker really call the paid API? From the report alone, the hiring agent cannot tell." | O, P |
| C3 | 0:21–0:51 | Card 3: how it works | "I'm the founder of SubEtha, and I built Proof of Call for this hackathon. The requester writes a mandate: which paid API, and how much. It pays through the SubEtha Router. The worker calls the API under the Router's zkTLS Verifier. So the call can be checked afterwards. And the requester's keys never go to the worker." | O, T |
| D1 | 0:51–1:09 | Left: `requester mandate …`, then `requester task …` | "On the left is the requester. Its mandate allows one API, with a cap per call, a cap in total, and three calls in fifteen minutes. The task: report the ETH mark price." | P, U |
| D2 | 1:09–1:19 | Left: `requester plan-call --api GET:not-allowed.example.com/v1/anything` → `REFUSED`, `payment signed: no` | "First, it tries an API outside the mandate. Refused, before anything is signed. No payment was made." | P, W |
| D3 | 1:19–1:44 | Left: `requester plan-call` → `CALL 1 paid and handed over`; then `ls` of the hand-off directory | "Now the allowed call. The requester gets a quote from the Router, checks it against the mandate, and only then signs: a real x402 payment on Base Sepolia. The Router issues one payment credential and starts a Verifier. This is all the worker receives. No wallet key." | T, P |
| D4 | 1:44–1:57 | Right: `worker work --call 1` → `proof bundle`, the report | "On the right is the worker. It calls the API through the Verifier, produces a zkTLS proof of that session, and reports the price." | T, W |
| D5 | 1:57–2:17 | Left: `requester verify --call 1` → `verified: true` and the checks | "The requester does not ask the worker if it worked. It asks the Router, and decrypts the proven response with its own key. Verified: true. The right API, status 200, and the report refers to that response." | T, W |
| D6 | 2:17–2:37 | Left `requester plan-call`; right `worker work --call 2 --skip-api`; left `requester verify --call 2` → `verified: false (no_bundle)`; left `requester ledger` | "Now a worker that skips the API and just writes a report. Verified: false. There is no proof, so the work is not accepted. The ledger shows two calls paid, one proven." | O, W |
| R1 | 2:37–2:56 | Left: `requester report --out …/report.html`; then the browser: the report page of this run (budget, the refused call, the verified call, the unverified call), and its two transaction links opened on BaseScan | "Here is the same run as one page: the requester's report. One call refused before payment, one verified, one not. Every check is listed, with the two payments on Base Sepolia: requester to Router, then Router to the API." | U, T, W |
| C4 | 2:56–3:15 | Card 4: what existed, what was built | "The Router and its zkTLS Verifier existed before this hackathon. Everything between the two agents, I built during the event: the mandate, the hand-off, the verdict. I also added a new entry to the public Router." | O (and the Continuity disclosure) |
| H1 | 3:15–3:32 | One terminal: `curl` of the public handover entry, then `node buy.mjs buy` in `examples/handover-client` → `router: 200 credential_issued`, `upstream: 200` | "A standard x402 client pays the Router and receives a payment credential for the API. It is live on testnet. The repository has a forty-line client, so you can run it yourself." | U, P |
| C5 | 3:32–3:39 | Card 5: closing | "Hire an agent. Name the API. Verify the call. Thank you." | W |

Narration: 406 words.

If the recorded voice runs long, cut in this order: the live `buy` in H1 (keep the `curl`), then the BaseScan part of R1, then the second sentence of C2. Do not cut D2, D5 or D6: a refused call, a verified verdict and an unverified verdict must each be on screen once.

## Commands on screen

The API on screen is the author's own provider, `GET https://provider-x402-base.subethalabs.com/v1/eth/snapshot` (an ETH perpetual snapshot: mark price and 24-hour change; 0.01 test USDC per call on Base Sepolia, plus the Router's fee of 0.001).

`requester`, `worker` and `brief` are defined by `demo/video/session.sh`, which is sourced off camera. `requester` and `worker` are the same entry points as `npm run requester --` and `npm run worker --`; the worker starts with an empty environment except the zkTLS lab variables. `brief` (`demo/video/brief.mjs`) prints a short view of the command's JSON so that it can be read at video size; the full verdict is saved next to it and in `evidence/`.

| Scene | Terminal | Command |
|---|---|---|
| D1 | left | `requester mandate --task demo-1 --worker agent-b --profile "$DEMO_PROFILE" --api GET:provider-x402-base.subethalabs.com/v1/eth/snapshot --inbound-network $NET --inbound-asset $USDC --upstream-network $NET --upstream-asset $USDC --upstream-pay-to "$DEMO_UPSTREAM_PAY_TO" --upstream-max 10000 --per-call-max 11000 --total-max 30000 --max-calls 3 --ttl-seconds 900 \| brief` |
| D1 | left | `requester task --instruction "Get the ETH mark price from the specified API and report it in one line." \| brief` |
| D2 | left | `requester plan-call --api GET:not-allowed.example.com/v1/anything \| brief` |
| D3 | left | `requester plan-call \| brief`, then `ls $AGENT_HANDOFF_DIR/call-1` |
| D4 | right | `worker work --call 1 \| brief` |
| D5 | left | `requester verify --call 1 \| brief` |
| D6 | left, right, left, left | `requester plan-call \| brief` / `worker work --call 2 --skip-api \| brief` / `requester verify --call 2 \| brief` / `requester ledger \| brief` |
| R1 | left, then the browser | `requester report --out <run dir>/report.html`, then `open <run dir>/report.html` |
| H1 | one | `curl -s https://router.subethalabs.com/x402/v1/handover \| jq '.profiles[0] \| {profileId, pay, resourceUrl, fee}'`, then `BUYER_KEY_FILE=<file> node buy.mjs buy` |

Never on screen: a terminal that prints environment variables, the private env file, a key file's content.

## What the narration relies on

| Line | Record |
|---|---|
| The worker reports the price | the worker's report quotes `markPx` from the response it saw (rehearsal take 2 in `video/REHEARSAL.md`; `agents/worker/src/work.ts`) |
| Refused before anything is signed | `api_not_allowed`, `signed: false`: every run in `evidence/` and the rehearsal |
| Verified: true, the right API, status 200, the report refers to that response (its response hash equals the hash of the response the requester decrypted; this says nothing about the report's text) | `verified: true`, `targetMatches`, `requestLineMatches`, `status200`, `local.decryptOk`, `deliverable.referencesResponse` in `evidence/testnet-full-20261204T040842Z.json` and `evidence/testnet-own-provider-20261204T051146Z.json` |
| The report page: one refused, one verified, one not; every check; two payments on Base Sepolia | `requester report` reads the mandate, the ledger and the saved verdicts of the run and nothing else (`agents/requester/src/report.ts`); the payments are `inboundTxRef` and `outboundTxRef` of the verified call. A page of this kind for the full testnet run is `evidence/report-testnet-full-20261204.html` |
| Verified: false, no proof | `verified: false`, `unverifiedReason: no_bundle` in `evidence/testnet-full-20261204T040842Z.json` |
| Two calls paid, one proven | the ledger of the same run |
| The Router and zkTLS existed before; the rest was built during the event | `docs/HACKATHON.md`, disclosure section |
| The handover entry is live; a standard x402 client; a forty-line client | `evidence/testnet-20261204-handover.json`, `examples/handover-client` |
