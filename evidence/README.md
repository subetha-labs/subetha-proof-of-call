# evidence/

**Note on two saved pages:** `agent-mode-report-model-20261204.html` and `agent-mode-report-mcp-20261204.html` were saved before the wording of the reports was corrected on 2026-12-04 (they say a matched quote "shows where the value came from" and name only the Router as what a requester trusts). They were rendered from requester homes that are not kept in this repository, so they are left as saved. The current wording — a matched quote is a whole value of a verified response and does not establish how the answer was produced; in proxy mode the Router-to-provider network path is trusted too — is in the README section "What this does and does not prove".

Records of real runs: transaction hashes with explorer links, the verdict of each call (Router checks, local decryption result, settlement references, the three amounts, the non-claims) and the requester's budget ledger. No payment header values, no private keys, no ownerKey, no order preimages, no local paths.

**To read a run as a page rather than as JSON**, open [`report-testnet-full-20261204.html`](report-testnet-full-20261204.html) in a browser: the mandate, the budget, and one card per call (refused before payment, verified, not verified) with each check and the transaction links. It is generated from `testnet-full-20261204T040842Z.json` and nothing else (`npm run requester -- report --evidence evidence/<file>.json --out <file>.html` renders any launcher evidence file; a test checks that the committed page matches). The launcher now writes such a page next to every evidence file.

A file named `synthetic-*` comes from a run with the lab fixture CA and no funds; `testnet-*` from a run with public PKI on Base Sepolia.

The order ids in the files below were derived with the domain tag in use at the time of those runs (`subetha-delegation-v1`); the tag is now `subetha-proof-of-call-v1`.

**Witness runs (requester and worker anywhere, every call on SubEtha's witness, worker found by ENS)** are described in their own Markdown files:

- [`witness-t7-20261204T174746Z.md`](witness-t7-20261204T174746Z.md) — a laptop running the toolkit `poc` hired `research.subetha-agents.eth` through the public witness: 2 of 2 calls verified, 5 of 5 quotes matched. Worker program: the LLM (its record names the brain `anthropic-api`).
- [`witness-hire-20261204T1801Z.md`](witness-hire-20261204T1801Z.md) — two hires on the walletless public page <https://demo.subethalabs.com/hire> (2026-12-04 18:01 and 18:03 UTC): each one call verified, 6 of 6 and 3 of 3 quotes matched (the no-call contrast 0 of 6 and 0 of 3), about 35 s each. Worker program: the LLM (Anthropic Claude through the API).
- [`witness-hire-nested-20261205T0019Z.md`](witness-hire-nested-20261205T0019Z.md) — one nested hire through the public page's API: `research.subetha-agents.eth` hired `worker-01.subetha-agents.eth`, the sub-worker's call verified, the top worker's claim backed by it. Worker programs: both deterministic (`research` ran the `sub-hire` program, `worker-01` the `scripted` one); no model was involved.
- [`delegated-d-real-20261204T214337Z.md`](delegated-d-real-20261204T214337Z.md) — the first real nested hire (2026-12-04 21:43 UTC), run from `poc serve` on the owner's Mac, after the commander had exited; `poc audit` found 0 disagreements. Worker programs: both deterministic, as in the nested hire above; no model was involved.

Which program a worker ran is the operator's statement; a requester cannot check it. On the public demo `research.subetha-agents.eth` has run the LLM for every hire, nested ones included, since 2026-12-05 00:42 UTC; `worker-01.subetha-agents.eth` is a deterministic script. A third nested hire on the public page, at 2026-12-05 00:34 UTC, also ran both workers as deterministic programs; it has no evidence file here.

## testnet-20261204-proof-of-call.json

Base Sepolia, 2026-12-04 (UTC 2026-12-03 22:16–22:21), requester and worker as two separate processes exchanging only the hand-off directory, pre-existing Router unchanged at `66d1877`, TLS mode proxy, public PKI.

| Run | Result | Transactions |
|---|---|---|
| Call outside the mandate | Refused before payment (`api_not_allowed`); nothing signed, no purchase at the Router | none |
| Allowed call (call 1) | **verified**: Router `delivered_private` for this intent, target and request line; requester decrypted the 326-byte response with its own key; the worker's report references the same response | inbound [`0xadaf9380…60ed`](https://sepolia.basescan.org/tx/0xadaf9380055898aee2f22e0ff5d7d6b309ee2cbceea959f8856458b13f6f60ed), outbound [`0xab80f079…4006`](https://sepolia.basescan.org/tx/0xab80f079daaf712b6cceb7174c76b59af00c81b6cdb17b53d65176228d6a4006) |
| Cheating worker (call 2) | **unverified** (`no_bundle`); the Router closed the session as `unknown (private_session_timeout)`; the call still counts as spent | inbound [`0x3342401b…3a8b`](https://sepolia.basescan.org/tx/0x3342401b5baa75f58806b6945408e2695b3e49cc5635f91996fa3e5bc5c93a8b); the upstream credential was issued and not used |

Spent by the requester: 4000 atomic test USDC (0.004). Paid by the Router upstream: 1000 atomic.

The first `verify` of call 1 printed `unverified`: the tool read the Router's status through the Router client's narrowed view, which drops the `private` section. That was a bug in this repository (fixed in `8ecf2d6`); the same call verified on the next run. Both verdict lines are in the ledger.

The verdicts in this file are saved outputs of the tool as it was at that run. They are a record, not an independent cryptographic verification of the run, and they predate checks added afterwards (the offer recipient and route-binding checks before signing, the `receiptRecorded` Router check, the worker's final-order checks); a verdict produced today has the additional `router.receiptRecorded` field. The flow was re-run with those changes in `testnet-rerun-20261204T033448Z.json` (below).

## testnet-rerun-20261204T033448Z.json

Base Sepolia, 2026-12-04 (UTC 03:34), written by the one-command launcher `demo/run-testnet.sh` (with `DEMO_SECOND_CALL=0`, `DEMO_UPSTREAM_MAX=1000`, `DEMO_PER_CALL_MAX=2000`, `DEMO_TOTAL_MAX=6000`), after the review fixes. Only `SUBETHA_ZKTLS_LAB_DIR` was set for the lab (no `SUBETHA_ZKTLS_DELIVERY_BIN`). Same pre-existing Router (unchanged at `66d1877`), TLS mode proxy, public PKI, same third-party test API. The worker ran with the launcher's reduced environment (lab variables only).

| Run | Result | Transactions |
|---|---|---|
| Call outside the mandate | Refused before payment (`api_not_allowed`); nothing signed, no purchase at the Router | none |
| Allowed call (call 1) | **verified**: every Router check true, including `receiptRecorded`; the offer's recipient and route binding were checked before signing; requester decrypted the 326-byte response; the worker's report references the same response | inbound [`0xec15123b…f870`](https://sepolia.basescan.org/tx/0xec15123b9e21bd2c84aeab8c457283baaf1b630d1997ee59aa5e7e51a9bcf870), outbound [`0xd7ef3e6e…18a2`](https://sepolia.basescan.org/tx/0xd7ef3e6e7f75bfd4bfccede7db23a077e4aa27d40e1983b5df5d661e719418a2) |

About 13 s from the mandate to the verdict (plan-call to hand-off 3 s, worker and verify 8 s together). Spent by the requester: 2000 atomic test USDC. Paid by the Router upstream: 1000 atomic.

Checked by hand after the launcher finished (not part of the JSON file): a second `verify --call 1` printed "already VERIFIED; returning the recorded verdict", returned the same verdict and left the saved verdict file byte-identical; the shared hand-off directory held only the task, the hand-off descriptor, the result and the bundle (the final order with the payment header had been removed by the worker).

The cheating-worker call was not repeated in this run (it costs a settled purchase); its record is the first file.

## testnet-20261204-handover.json

Base Sepolia, 2026-12-04. Acceptance of the Router's credential handover entry. The buyer is the unmodified `@x402/fetch` + `@x402/evm` client in both runs.

- USDC (UTC 03:38–03:43): a local Router process from `subetha-router` branch `task/credential-handover` at `3806b39` (real composition, one static route plus `router.handover`).
- zUSDC (UTC 05:03): the hosted Router `https://router.subethalabs.com`, image `b-683f970` built from `main` after the entry was merged. The description of the live entry is at <https://router.subethalabs.com/x402/v1/handover>.

| Run | Result | Transactions |
|---|---|---|
| USDC order | **issued and used**: the client got 402 then 200 with one signature (1.9 s); the returned `PAYMENT-SIGNATURE` header, presented by the buyer itself to the third-party API, got 200 and a receipt whose payer is the Router's sending key. The Router sent no paid request upstream | inbound [`0x992f9562…fe19`](https://sepolia.basescan.org/tx/0x992f9562bd50246ffdccfb3cfa30681d62a32a9391a32167aafafadd6a77fe19), upstream [`0x1d199a84…8794`](https://sepolia.basescan.org/tx/0x1d199a849f198f8e3ff621df254835ff94330814a0be7261c536af6944188794) |
| zUSDC order (hosted Router) | **issued and used**: on `https://router.subethalabs.com` the unmodified client got 402 then 200 with one signature (4.5 s), paying 4,000 zUSDC to a per-order address from the SubEtha Coordinator; the returned header, presented by the buyer itself, got 200 and a receipt whose payer is the Router's sending key. Journal: settle → release → issuance → complete (once) | inbound [`0x2f85409d…1df0`](https://sepolia.basescan.org/tx/0x2f85409d47229157ac47c7c472fc9dc8185063975ed9a2c47037d164d4981df0), upstream [`0x77879a82…194a`](https://sepolia.basescan.org/tx/0x77879a82e046384a23dc9d2ec00dd5c260a2a24633f003d73c9aede70db9194a) |

Also checked on the hosted zUSDC run: a plain GET of the same URL returns the same value with no challenge; the Coordinator shows the order settled, released and completed once with no mismatch; the header value is only in the purchase's vault file on the host, and the order value is absent from the runtime directory, the container logs and the proxy's log. Both transactions have status success; finality and retrieval after a restart of the hosted Router were not checked.

Also checked on the local USDC run: a second plain GET and a GET after a Router restart return the same value with no new journal rows; the status read needs the order value (404 without it) and never carries the header value; the header value is on disk only in the purchase's vault file, and the order value nowhere. All three transactions (including the top-up of the test buyer, [`0x81d53c3d…4a11`](https://sepolia.basescan.org/tx/0x81d53c3d0bfb81b34779917d5320b0f6a807b10ec779b8c6c5025960fcd44a11)) have status success; finality was not checked.

The first USDC attempt was refused before payment (`per_purchase_limit`): with USDC both legs fall in the same budget bucket, so the operator's per-purchase limit must cover inbound plus outbound. That was a configuration error of the run, not a code change.

## testnet-rename-check-20261204T035008Z.json

One run of `demo/run-testnet.sh` after the rename to Proof of Call (new environment variable names and order-id domain tag) and after a restart of the demo Router: the disallowed call was refused before any payment (`api_not_allowed`), and the allowed call was verified (`verified: true`, paymentId `f1349fdf-e0e6-417b-bd92-6e81959858d2`). The second call and the cheating-worker case were not run.

## testnet-full-20261204T040842Z.json

Base Sepolia, 2026-12-04 (UTC 04:08), written by `demo/run-testnet.sh` with its default sequence (cheating-worker branch on; `DEMO_UPSTREAM_MAX=1000`, `DEMO_PER_CALL_MAX=2000`, `DEMO_TOTAL_MAX=6000`), after the review fixes and the rename. Same pre-existing Router (unchanged at `66d1877`), TLS mode proxy, public PKI, same third-party test API.

| Run | Result | Transactions |
|---|---|---|
| Call outside the mandate | Refused before payment (`api_not_allowed`); nothing signed | none |
| Allowed call (call 1) | **verified**: every Router check true (`delivered_private`, intent, target, request line, status 200, receipt recorded, delivery proof, proxy mode); the requester decrypted the 326-byte response with its own key; the report references that response. paymentId `09b26563-ec2d-4124-b88d-16970355065c` | inbound [`0x30d67bde…85cb`](https://sepolia.basescan.org/tx/0x30d67bde304a4ffff6f6537cc600419bcb4c8cb9a9ed72b07f7d84f4cb7d85cb), outbound [`0xc174ed85…ebd8`](https://sepolia.basescan.org/tx/0xc174ed85fae23803a64a008302cb1cb5e3dbbe650651d00e19bab00820c5ebd8) |
| Cheating worker (call 2) | **unverified** (`no_bundle`): the worker wrote a report without calling the API; at verification the Router still showed the session open (`awaiting_session`), with no delivery proof. paymentId `0808d343-1cd6-4001-868e-0b0edf6ff0cb` | inbound [`0xf509c8ae…ee6d`](https://sepolia.basescan.org/tx/0xf509c8aecdc5a9a6e059512e4f1137be835a74f1e0c89925b8184497843bee6d) |

Ledger: 4000 atomic test USDC consumed of a 6000 total cap, one verified call of two.

## testnet-explicit-bin-20261204T051026Z.json

Base Sepolia, 2026-12-04 (UTC 05:10), `demo/run-testnet.sh` with the lab binary given through `SUBETHA_ZKTLS_DELIVERY_BIN` and `SUBETHA_ZKTLS_LAB_DIR` unset, `DEMO_SECOND_CALL=0`. The disallowed call was refused before payment; the allowed call was verified (paymentId `ebbee0f6-7f9c-4f2b-a5d9-90b7bc5e93d0`, inbound [`0x6d974e1c…e9e6`](https://sepolia.basescan.org/tx/0x6d974e1c4fb82151f075597a5ce8b8a109ae1970e172577e79eb70b5e3fbe9e6), outbound [`0xfe398f36…ac9a`](https://sepolia.basescan.org/tx/0xfe398f36dec9d43e1fb9e385f240efea189feda255725e46e18848343625ac9a)).

## testnet-own-provider-20261204T051146Z.json

Base Sepolia, 2026-12-04 (UTC 05:11), `demo/run-testnet.sh` against the own provider `GET https://provider-x402-base.subethalabs.com/v1/eth/snapshot` (0.01 USDC; Router profile with upstream at most `10000` and flat fee `1000`, so `DEMO_UPSTREAM_MAX=10000 DEMO_PER_CALL_MAX=11000`), `DEMO_SECOND_CALL=0`. The disallowed call was refused before payment; the allowed call was verified (`delivered_private`, status 200, the requester's own decryption; paymentId `38b1f959-7bed-4de0-acc0-5d3df33145f3`, inbound [`0xaf22a849…5cee`](https://sepolia.basescan.org/tx/0xaf22a849790055c5b9b427b75c489cffa85176c0124256f57ae55cd44a675cee), outbound [`0x35843a40…791f`](https://sepolia.basescan.org/tx/0x35843a40460c15d572674d3b362298cd884f559a6f436fb35136b2385caf791f)).

## Example client against the public handover entry

2026-12-04 (UTC 05:12): `examples/handover-client/buy.mjs buy` against `https://router.subethalabs.com` with zUSDC (4,000 atomic). Router: 200 `credential_issued`, paymentId `55a32fdb-2ef7-4e94-9fd3-bcfbc18ccfaa`. The buyer's own request to the upstream with the returned header: 200, receipt payer `0x5d78CBD6fFA81a5dBe435ccfC79271a0F6a42274` (the Router's sending address), upstream transaction [`0xaa20274b…bf10`](https://sepolia.basescan.org/tx/0xaa20274bcfae5c0d3f09528866c03bc0dfbae0815c3b50ee4d200ab5bb0cbf10). No evidence file: the script prints its result and stores nothing.

Finality was not checked for any of these transactions.

## reliability-20261204.json

Aggregate result of the reliability test of the launcher (30 purchases, 141,000 atomic test USDC): 8 of 8 default runs with the third-party API and 7 of 7 runs with the own Provider passed when paced; 0 of 8 runs started back to back passed, because the Router allows 3 quotes a minute and 2 zkTLS sessions at a time. The launcher now waits instead. Failure modes and timings: [`demo/RELIABILITY.md`](../demo/RELIABILITY.md).

## reliability-own-facilitator-20261204.json

Aggregate result of repeated launcher runs in the configuration used for the recording (demo Router settling through SubEtha's own EVM facilitator, own Provider; 12 purchases, 132,000 atomic test USDC, 2026-12-04 06:30–06:34 UTC): 9 of 10 verified-call-only runs passed (15.8 / 18.0 / 24.2 s), and the default sequence passed once. All 12 inbound settles through the own facilitator succeeded. In the failed run the Provider answered the paid request with a status other than 200 inside the zkTLS session; the requester had paid the Router 11,000 atomic and nothing was paid upstream. Finality was not checked.

## testnet-own-facilitator-20261204T062552Z.json (and .html), and the two switch runs

Base Sepolia, 2026-12-04 (UTC 06:25–06:28), after the demo Router's inbound facilitator was changed from the third-party `facilitator.payai.network` to SubEtha's own EVM facilitator (the one the hosted Router runs). The own provider `GET https://provider-x402-base.subethalabs.com/v1/eth/snapshot`, 11,000 atomic per call.

| Run | Facilitator | Result | Transactions |
|---|---|---|---|
| `testnet-own-facilitator-20261204T062552Z` (default sequence) | own | refused before payment; call 1 `verified: true` (paymentId `689e00d7-8a85-4249-a464-ec611a055291`); call 2 without a proof `verified: false` (`no_bundle`, paymentId `703714f5-ae76-4482-b395-b6270c1133eb`); report written | inbound [`0xe0d2a5e8…aebc`](https://sepolia.basescan.org/tx/0xe0d2a5e8353832dfd60aa9740c51acd0adb22d1cc68ced3aad24da839e9caebc) (sender: the own facilitator's signer `0x0968…0480`, checked on chain) and [`0xe36019d1…b05d`](https://sepolia.basescan.org/tx/0xe36019d1e45580261146fcf0d673f48e5b37286205ad72e90aedf6700033b05d), upstream [`0x0f09133b…c47b`](https://sepolia.basescan.org/tx/0x0f09133bb456cf887c3ab8a2bb3770f2bd5a7c2d3137df7974841133c441c47b) |
| `testnet-payai-switch-20261204T062640Z` (verified call only) | payai (fallback) | `verified: true`, paymentId `8a4eba03-44fd-4dfa-a859-179b50a0cc96` | inbound [`0x8b34c6ac…852e`](https://sepolia.basescan.org/tx/0x8b34c6ac0d7ae023bdd3cc131187cffbeb72cbf1d42450bc902b300447ba852e), upstream [`0x463e586a…db1d`](https://sepolia.basescan.org/tx/0x463e586a9a25551cdb083ec83ee2a50c54c564812aed1310a779b1087dd4db1d) |
| `testnet-own-facilitator-back-20261204T062717Z` (verified call only) | own again | `verified: true`, paymentId `c80fe550-2100-4838-8b29-6a035c6ff943` | inbound [`0xc5b2b4ad…0f61`](https://sepolia.basescan.org/tx/0xc5b2b4addc983ad26438a83943b06994e0699c1a83b74481e108184a7b560f61), upstream [`0xb6ed4c92…736c`](https://sepolia.basescan.org/tx/0xb6ed4c9292362f74238c48cdfbcd6b801e579a9d422eab1503c8b1f5fca6736c) |

The preflight's facilitator check answered GO for both facilitators. Each switch is a stop of the demo Router by its pid and a start with the other start script. Finality was not checked.

## agent-mode-20261204.json

Agent mode (branch `agent-mode`, `specs/agent-mode.md`): three testnet tasks in which the worker chose among three
paid APIs — a scripted worker, a language model through Claude Code on the owner's machine, and Claude Code as an MCP
client of the live service ("bring your own agent"). 6 paid calls, all verified; every claim of every answer backed
by a proven response; one request for an API outside the mandate refused before payment. The two task reports are
`agent-mode-report-model-20261204.html` and `agent-mode-report-mcp-20261204.html`.

## agent-mode-review-fixes-20261204.json

Agent mode after the fixes of the independent review of the branch (one execution gate with the scenario runs, ledger-decided payment status, pending and `task_status`, Host and Origin checks): Claude Code as the MCP client of a local live service, twice with the same prompt. Each time the request for an API outside the mandate was refused before payment, two paid calls were verified, and all 6 submitted quotes matched. In the second run the tool wait was set to 3 seconds, so both calls answered `pending` and were read through `task_status`. 4 purchases, 44,000 atomic test USDC.
