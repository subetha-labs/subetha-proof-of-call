# Rehearsal record for the demo video

## Payment scope (written before any payment)

Written on 2026-12-04 shortly before 05:42 UTC, before the first payment of the rehearsal was signed (05:42:34 UTC, from the ledger). The exact time of writing was not recorded.

- **Network and asset**: Base Sepolia, test USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`). Testnet only.
- **Who is paid**: the local demo Router (`127.0.0.1:8510`), by the requester's test wallet over x402; the Router then pays the API named in the mandate from its own balance.
- **Per take**: at most 2 paid calls (one verified, one by the worker that skips the API). Each call is capped by the mandate: at most 0.012 test USDC per call and 0.03 in total.
- **Number of takes**: at most 3 rehearsal takes in this session, so at most 6 paid calls and 0.072 test USDC.
- **Public Router** (`https://router.subethalabs.com`): read-only requests only in rehearsal. No purchase.
- The Router's own limits are not changed.

## Take 1 — 2026-12-04 05:42–05:43 UTC

Run with the commands of [RECORDING.ja.md](RECORDING.ja.md) (`session.sh`, each command piped to `brief`), requester and worker as separate shells sharing only the hand-off directory. API: the third-party test API `GET https://tollbooth-hello-testnet.sjwilliams8.workers.dev/hello` (mandate: upstream at most 1000, per call 2000, total 6000, 3 calls, 900 s). Not recorded on video: this take measured the times and the text on screen.

| Scene | Command | Result on screen | Machine time |
|---|---|---|---|
| D1 | `requester mandate …` | `MANDATE created`, the allowed API, caps, expiry | 0.6 s |
| D1 | `requester task …` | `TASK written for the worker` | 0.5 s |
| D2 | `requester plan-call --api GET:not-allowed.example.com/v1/anything` | `refused before any payment: api_not_allowed`; `REFUSED at the policy check`, `payment signed: no` | 0.9 s |
| D3 | `requester plan-call` | five disclosure lines, `CALL 1 paid and handed over`, 0.002 test USDC (API price 0.001 + Router fee 0.001) | 3.9 s |
| D3 | `ls` of the hand-off directory | `handoff.json`, `order_final.json` | — |
| D4 | `worker work --call 1` | `proof bundle: bundle.json`, the report, the response hash | 4.3 s |
| D5 | `requester verify --call 1` | `call 1 VERIFIED`; `verified: true`, status `delivered_private`, every check `yes` | 4.5 s |
| D6 | `requester plan-call` | `CALL 2 paid and handed over` | about 4 s |
| D6 | `worker work --call 2 --skip-api` | `proof bundle: none`, report "done (the API was not called)" | 0.5 s |
| D6 | `requester verify --call 2` | `call 2 UNVERIFIED (no_bundle)`; `verified: false`, status `awaiting_session` | 0.6 s |
| D6 | `requester ledger` | calls paid 2 of 3, calls proven 1, spent 0.004 of 0.006 test USDC | 0.4 s |
| R1 | `requester report --out …/report.html` | one page: budget (0.004 of 0.006 test USDC, 1 verified of 2 paid calls), the mandate, `Refused before any payment`, `Verified` with every check `PASS`, `Not verified`; three BaseScan links | under 1 s |

The worker's shell, started without the demo variables and set up by `session.sh worker`, held no Router token and no funding key (checked by counting matching variable names: 0). The worker process itself is started with `env -i` and receives only `PATH`, `HOME`, the worker home, the hand-off directory and the zkTLS lab variables.

Transactions (Base Sepolia; finality not checked):

- Call 1, requester to Router: [`0xff63e9d1…1a31`](https://sepolia.basescan.org/tx/0xff63e9d1aa0e293b52f95dd23f11144c09fd0929a058aaf9d566e7a4ded51a31)
- Call 1, Router to the API: [`0x41c8b44e…34b3`](https://sepolia.basescan.org/tx/0x41c8b44e0af3fea8f82776296e68617dfa2bcb780e9391cd7b4ffebba8dc34b3)
- Call 2, requester to Router: [`0x669f765d…778e`](https://sepolia.basescan.org/tx/0x669f765d9a2ba1ad8cd4b834091cb92eb96d642600e3a4ea82f1f74bf975778e)

Spent in this take: 0.004 test USDC by the requester (2 paid calls of the 6 in the scope above).

Also measured, read-only: `curl https://router.subethalabs.com/x402/v1/handover` answered 200 in 0.6 s.

### What the times mean for the script

Every terminal scene finishes on screen well inside the time its narration takes (the longest wait is about 4.5 s; the shortest narration of a paid scene is about 13 s). So the voice decides the length of every scene, no wait needs cutting, and nothing needs speeding up. The planned total is 3:39 at the author's measured reading pace.

## Take 2 — scope note (written before the take)

Second of the three takes in the scope above, against the own provider `GET https://provider-x402-base.subethalabs.com/v1/eth/snapshot`: at most 2 paid calls of 0.011 test USDC each (API price 0.01 + Router fee 0.001), mandate caps 11000 per call and 30000 in total. Paid by the requester's test wallet to the local demo Router; the Router pays the provider's recipient `0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1`.

## Take 2 — 2026-12-04 06:20 UTC, the own provider

Before the take: `npx tsx demo/preflight.ts <scratch dir> --live` printed `GO` on every check and `preflight: GO` (Router up and the profile listed, the API's 402 asks 10000 to the mandated recipient, caps, clock, both balances, the inbound facilitator). Then the commands of [RECORDING.ja.md](RECORDING.ja.md) as written, with the worker's report text of commit `41906c0` (it quotes values of the response).

| Scene | Result on screen | Machine time |
|---|---|---|
| D1 | `MANDATE created`: `GET provider-x402-base.subethalabs.com/v1/eth/snapshot`, at most 0.011 test USDC per call, 0.03 in total, 3 calls; `TASK written for the worker`: "Get the ETH mark price from the specified API and report it in one line." | 0.5 s and 0.4 s |
| D2 | `refused before any payment: api_not_allowed`; `payment signed: no` | 0.9 s |
| D3 | `CALL 1 paid and handed over`, 0.011 test USDC (API price 0.01 + Router fee 0.001); the hand-off directory holds `handoff.json` and `order_final.json` | about 4 s |
| D4 | `proof bundle: bundle.json`; report: "… answered markPx = 1556.7, prevDayPx = 1603.5, dayNtlVlm = 2566910974.9324817657, change24h.absolute = -46.8, change24h.percent = -2.91." (seven rows at this width) | 4.6 s |
| D5 | `call 1 VERIFIED`; `verified: true`, `delivered_private`, every check `yes` | 4.7 s |
| D6 | `CALL 2 paid and handed over` (3.8 s); `proof bundle: none`, "done (the API was not called)" (0.4 s); `call 2 UNVERIFIED (no_bundle)`, `verified: false` (0.6 s); ledger: calls paid 2 of 3, calls proven 1, spent 0.022 of 0.03 test USDC (0.4 s) | about 5 s in all |
| R1 | `requester report` wrote the page; `txlinks 1` printed the two links below | under 1 s |

Transactions (Base Sepolia; finality not checked):

- Call 1, requester to Router: [`0xb868c7d5…f77d`](https://sepolia.basescan.org/tx/0xb868c7d557a5e67a240054922918956698cb3fbfd7fad932b85d3fb0027cf77d)
- Call 1, Router to the API: [`0x8cb8f743…4697`](https://sepolia.basescan.org/tx/0x8cb8f7433720d78c0f9b5a962317570c66b1ef46125f91bbb524e6844bc14697)
- Call 2, requester to Router: [`0xc3965898…8c2a`](https://sepolia.basescan.org/tx/0xc3965898995fcde495824ec6c6d3b902f56eb2a7d2a483bf824322901a428c2a)

Spent in this take: 0.022 test USDC by the requester (calls 3 and 4 of the 6 in the scope).

Times from the reliability runs of the same day ([../RELIABILITY.md](../RELIABILITY.md), `evidence/reliability-20261204.json`): the longest single step seen was 7.7 s. Plan for 8 s per step; every terminal scene is longer than that.

## After the demo Router's change of facilitator (2026-12-04, about 06:30 UTC)

The demo Router was restarted to settle inbound payments through the own EVM facilitator, with a higher lifetime limit (see [../RELIABILITY.md](../RELIABILITY.md)). With the facilitator URL loaded from a private file, the live preflight for the own provider printed `GO` on all seven checks, `preflight: GO` and `"ok":true`, and exited 0. No paid take was run with these video commands after the change; the launcher runs after the change are recorded in `evidence/README.md`.

## Scene H1 — scope note (written before the purchase)

Asked for by the owner on 2026-12-04. One purchase through the public testnet Router's handover entry (`https://router.subethalabs.com/x402/v1/handover`), exactly as `examples/handover-client/README.md` describes: `node buy.mjs buy` once, with the default upstream API and the script's own cap (at most 13,000 atomic zUSDC per payment). Expected cost: 4,000 atomic zUSDC (0.004: API price 0.001 + the Router's flat fee 0.003) on Base Sepolia, paid by the test buyer account. Nothing else is sent to the public Router except the read of the entry's description.

## Scene H1 — 2026-12-04 06:33 UTC, the public Router

The two commands of scene H1, in `examples/handover-client`:

- `curl -s https://router.subethalabs.com/x402/v1/handover | jq '.profiles[0] | {profileId, pay, resourceUrl, fee}'` printed `ho-zusdc`, `zusdc`, the resource URL and the flat fee 3000.
- `node buy.mjs buy` (the key read from a file given off screen) printed `router: 200 credential_issued` (paymentId `b4fabaf6-1f59-4423-9305-fa79d9abe29c`), then `upstream: 200` with a receipt whose payer is `0x5d78CBD6fFA81a5dBe435ccfC79271a0F6a42274` (the Router's sending address) and transaction [`0x06ab97a6…b56c`](https://sepolia.basescan.org/tx/0x06ab97a65b30bbe9de7df583ba5dfdefcd3e903cbebc4870bfaf30661515b56c), then the API's body. 6.3 s from start to end. Finality not checked.

The three output lines are long: the receipt line and the body line wrap in a terminal narrower than about 200 columns. Use the full screen width for this scene.

## Requester agent — scope note (written before the take)

The owner chose the requester-agent scenes as the main part of the video (2026-12-04). One rehearsal take on the local demo Router (`127.0.0.1:8510`) with the requester agent tools of `agents/requester-mcp/`: Claude Code (headless, only these tools) as the requester hires one model subagent and then one cheating subagent with the same mandate. At most 2 paid calls of at most 0.012 test USDC each, at most 0.03 test USDC in total (the data directory's ceiling is set to 30000 atomic), paid by the requester's test wallet to the Router; the Router pays the own provider's recipient `0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1`. The cheating subagent makes no paid call. A second take only if the first fails before any payment.

Take 1 (13:09:47–13:10:57 UTC) paid 2 calls (0.022 test USDC) for the model subagent, then the cheating hire was refused with `over_ceiling`: the ceiling of the data directory counts what each hire's mandate allows (0.03 each), so 30000 left no room for a second hire. That was an error in the rehearsal's start script, not in the tools.

What the model subagent's part of take 1 showed (69 s for the whole session, the prompt of `video/RECORDING.ja.md` section "第 3 稿" without its last change about the report path):

- Claude Code called, in this order: `list_providers`, `create_mandate` (ETH and SOL snapshots, 12000 per call, 30000 in total, 3 calls, 15 minutes), `hire_subagent` (`claude-subagent`), `task_status` (waitSeconds 50), `get_result`, then `hire_subagent` (`cheating`), refused `over_ceiling`. Headless mode loaded the tools with one `ToolSearch` call first.
- The result: two paid calls (ETH, SOL), both verified; all 6 quotes matched (`data.markPx`, `data.change24h.percent`, `data.prevDayPx` of each); 0.022 of 0.03 spent; two sentences named as not checked (the conclusion "ETH moved more than SOL" and a sentence about the data source). The agent showed the answer as untrusted text and listed what the record does and does not establish.
- It printed the report path as an absolute path, which would put the home directory on screen. The recording prompt now asks for the relative `reportFile`.
- Transactions (Base Sepolia; finality not checked): call 1 [`0xbbdd3cbb…4963`](https://sepolia.basescan.org/tx/0xbbdd3cbb255dd154eddc384e014234bba0471fe7b0d4e89ec020fba1a6a54963) and [`0xdd7e7581…691de`](https://sepolia.basescan.org/tx/0xdd7e7581cd36a8b403fab93ab1a595888769862d8831b2e3487712d6e4e591de); call 2 [`0x0d4486de…dc51`](https://sepolia.basescan.org/tx/0x0d4486deb3869d5f432e2c84a88df54212da420c523b075c13b91995ead7dc51) and [`0x870b373a…a458`](https://sepolia.basescan.org/tx/0x870b373ac057b1c7cc15595217566b2b3eb8d685bdc82e0ba156ee4792eba458).

Scope of take 2, written before it: the owner approved raising the data directory's ceiling to 60000 atomic (2026-12-04), room for the two mandates of 0.03. Same Router, same APIs, a new data directory, the recording prompt of `video/RECORDING.ja.md` section "第 3 稿". What bounds the payments is the mandate: at most 0.03 test USDC in total and at most 0.012 per call. A call to these APIs costs 0.011, so a third call would pass the total and is refused before payment; the model subagent can pay for at most 2 calls (0.022). The cheating subagent makes no paid call (it never asks for one, by its code).

## Requester agent — take 2, 2026-12-04 13:19–13:21 UTC

The prompt of `video/RECORDING.ja.md` section "第 3 稿" (with the relative report path), the start script with the ceiling at 60000 and a new data directory. 81 s for the whole session, timed around the `claude -p` command.

Sources for what follows: the session's own output (Claude Code's tool calls, the tools' results and its final summary, kept locally and not in the repository because the tool results carry local paths), and the two report pages of the session's data directory, opened in a browser.

- Claude Code called: `list_providers`, `create_mandate`, `hire_subagent` (`claude-subagent`), `task_status`, `get_result`, then `hire_subagent` (`cheating`, under the same mandate), `task_status`, `get_result`. It also created a second mandate with the same terms in parallel and tried to hire under it; that hire was refused `over_ceiling` (two hires of 0.03 had used the 0.06), and the agent explained the detour in its summary. The recording prompt now says to use the same mandate and not to create another.
- Model subagent: two paid calls (ETH, SOL), both verified; all 8 submitted quotes matched (`data.markPx`, `data.prevDayPx`, `data.change24h.absolute`, `data.change24h.percent` of each); 0.022 of 0.03 spent; two sentences not checked (the conclusion "ETH moved more than SOL" and the sentence about the market).
- Cheating subagent: an answer that begins "I checked the APIs." and gives a mark price and a one-day change for each API; no paid call; none of 4 quotes matched (`call_unknown`); nothing spent.
- The agent's summary put the two side by side ("Both answers sound equally sure of themselves. The cheating one even says 'I checked the APIs.' Only the requester's record tells them apart."), named what the record does not establish, and printed the report paths as `task-…/report.html` (relative). No absolute path in the summary.
- Both task reports open as pages: "All 8 submitted quotes matched proven API responses" with the matched values underlined and, for each, the field of the verified response it matches (`data.markPx` of call 1), and "None of the submitted quotes matched a proven API response" with `QUOTE NOT MATCHED` and `NO SUCH PAID CALL` for each quote.
- Transactions (Base Sepolia; finality not checked): [`0x1781258f…09e7`](https://sepolia.basescan.org/tx/0x1781258f75608c1b2a4774489e2647066ea9f4a0d8d459ab1fc0b950035709e7), [`0x3c72c3ff…d345`](https://sepolia.basescan.org/tx/0x3c72c3ff9fc14c3f4e48a3bb305fc97abf85b3d1078e6e37ac3041d9766bd345), [`0x9659441e…e069`](https://sepolia.basescan.org/tx/0x9659441eddba55015be8d841a7b57ccc49c11f9baa9ed688703d45124891e069), [`0xf09d679e…24f0`](https://sepolia.basescan.org/tx/0xf09d679e3965413ae7ac7999b2e3154dbea47cbbbdc42b6a609471b5a75e24f0) (requester to Router and Router to the API, for each of the two calls).

Spent in the two requester-agent takes: 0.044 test USDC (4 paid calls), within the scope written above.

Lines R1–R4 checked against take 2: the mandate (two APIs, 0.03, three calls), a separate subagent process, two verified calls with every quote matched and 0.022 of 0.03, and a cheating subagent that says it checked the APIs and gives prices while the record shows no call, no matched quote and nothing spent. All hold.

## Not rehearsed yet

- A paid take with the video commands after the demo Router changed its facilitator (see above).
- The assembly script (`build.py`) was run end to end with placeholder inputs only (a tone and a test pattern): it produced a 1920×1080, 30 fps video of 3:35 with burned-in subtitles. It has not been run with real recordings.
