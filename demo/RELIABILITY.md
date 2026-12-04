# Demo reliability

What was measured on 2026-12-04 (Base Sepolia, one local Router, `demo/run-testnet.sh`), how the demo fails, and what to
check before a recording. Aggregate numbers are in `evidence/reliability-20261204.json`.

## Result

| Runs | Sequence | Succeeded | Total time, s (min / median / max) |
|---|---|---|---|
| 8, at least 100 s apart | third-party test API, default sequence (refused, verified, call without a proof) | 8 of 8 | 17.3 / 17.8 / 23.6 |
| 5, 25 s apart | own Provider (`provider-x402-base.subethalabs.com/v1/eth/snapshot`), verified call only | 5 of 5 | 15.6 / 16.2 / 17.2 |
| 2 | own Provider, default sequence (one of them right after a Router restart) | 2 of 2 | 19.1 and 22.1 |
| 8, started back to back with no pause | third-party test API, default sequence | **0 of 8** | refused by the Router's limits, see below |
| 10, one after another (launcher pacing only), **own facilitator** | own Provider, verified call only | **9 of 10** | 15.8 / 18.0 / 24.2 (the two slowest include a pacing wait) |
| 1, **own facilitator** | own Provider, default sequence | 1 of 1 | 47.2, including pacing waits after the ten runs before it |

Every successful run wrote its HTML report, and the report regenerates byte for byte from the run's files.

The last two rows are the configuration used for the recording (the demo Router settling through SubEtha's own facilitator;
`evidence/reliability-own-facilitator-20261204.json`). All 12 inbound settles through the own facilitator succeeded. The one
failed run was the Provider: inside the zkTLS session it answered the paid request with a status other than 200, so the
worker's session stopped (`executor_session_failed`) and the launcher exited 1 after 7.7 s. The requester had already paid
the Router 11,000 atomic; nothing was paid upstream. See "Failure modes".

Per scene, seconds (min / median / max over the 8 default runs; own Provider default sequence in brackets):

| Scene | Seconds |
|---|---|
| 0 preflight | 0.6 / 0.7 / 1.0 (1.4–1.5 with the live checks) |
| 1 mandate | 0.8 / 0.8 / 0.9 |
| 2 call outside the mandate, refused | 0.6 / 0.7 / 0.7 |
| 3 plan and pay | 2.4 / 2.6 / 3.4 (2.9–5.5) |
| 4 worker, zkTLS session, proof | 3.8 / 4.0 / 5.8 (3.9–5.1) |
| 5 verify | 4.6 / 4.6 / 7.7 (4.5–4.8) |
| 6 second call, no API call | 2.8 / 3.1 / 3.5 (3.4–4.6) |
| 7 verify second call | 0.6 / 0.7 / 0.9 |
| 8 ledger, evidence, report | 0.8 / 0.8 / 1.0 |

For a script: plan for 25 s for the whole sequence and 8 s for the slowest single scene.

## The one real hazard: running again too soon

A Router limits its callers, and a run cannot read those limits. With the Router's defaults:

- **3 quotes per clock minute per caller.** One default run asks for 2.
- **2 zkTLS sessions at a time.** The call without a proof (scene 6) holds one until its deadline, 180 s after the
  purchase.

So a second run within the same minute, or a third run within three minutes, is refused in the middle. Before the fix
below, 8 of 8 back-to-back runs failed: `quote_failed:rate_limited:rate_source` (nothing signed), and once
`rejected:private_capacity` (the payment was signed, the Router refused it before settling; nothing moved).

What the launcher does now:

- It notes its own quotes and sessions in `runtime/router-usage.log` (`DEMO_USAGE_FILE`), and the preflight **waits**
  (up to 240 s, saying why) until a run fits. Checked end to end: a run started 15 s after the previous one waited 164 s
  and then passed.
- If the Router still refuses, the launcher prints what the reason means and whether anything was paid.

The note file only knows the runs of this checkout's launcher. Runs made by hand, from another checkout or by another
program are not in it. That includes the two-terminal flow used for the video (`demo/video/session.sh`): the commands
typed there go to the Router directly, with the same 2 quotes and the same held session, and nothing waits for you. **On the recording day: wait 3 minutes after any other run before the take.** The limits can be
told to the preflight with `DEMO_ROUTER_QUOTES_PER_MINUTE`, `DEMO_ROUTER_MAX_SESSIONS` and `DEMO_ROUTER_SESSION_SECONDS`.

## Preflight: GO or NO-GO

`demo/run-testnet.sh` runs it first and stops on NO-GO. By hand, with the same environment as the launcher:

```bash
npx tsx demo/preflight.ts runtime/preflight-check --live
```

It only reads (the Router's listing, the API's unpaid answer, balances over a public RPC, the facilitator's
`/supported`); nothing is paid and nothing is created at the Router. Checks:

| Check | NO-GO when |
|---|---|
| zkTLS lab binary, SRS file, Router checkout | missing or unusable |
| Router | not answering, token refused, the profile not listed or on another asset |
| API | not answering 402, another recipient than `DEMO_UPSTREAM_PAY_TO`, a price above `DEMO_UPSTREAM_MAX` |
| Mandate caps | one call or one run costs more than `DEMO_PER_CALL_MAX` / `DEMO_TOTAL_MAX` |
| Clock | more than 30 s away from the API's clock (payment signatures carry a validity window) |
| Requester funds | less than one run; it also says how many runs the balance covers |
| Router funds (optional) | set `DEMO_ROUTER_OUTBOUND_ADDRESS` to the Router's sending address |
| Inbound facilitator (optional) | set `DEMO_INBOUND_FACILITATOR_URL` to the facilitator the Router settles through |
| Pacing | an earlier run of this launcher still holds the Router's limits (the launcher waits instead) |

The two optional checks are skipped, not failed, when their variable is not set. Set both for a recording.

## Failure modes

Each was provoked once. "Paid" means test USDC left the requester's account.

| What goes wrong | What you see | Paid? | Recover |
|---|---|---|---|
| The Provider answers the paid request with a status other than 200 (seen once in the 11 paid calls to the own Provider in the own-facilitator batch of 2026-12-04) | scene 4 stops: `"stage": "session"`, `"reason": "executor_session_failed"`; the worker's `lab-session.log` says `status line not 'HTTP/1.1 200 OK'`; launcher exit 1 | Yes to the Router (the call's amount); nothing upstream | Wait 3 minutes, start a new take in a new run directory. The call cannot be resumed. If it repeats, record with the third-party test API |
| Router not running, wrong URL | `preflight: NO-GO: Router: … does not answer` | no | start the Router, run again |
| Inbound facilitator unreachable | scene 3 stops: `unknown:source_verify_unavailable`, `signed: true` | no (the Router settled nothing and wrote nothing); the run's ledger counts the amount as spent | run again when the facilitator answers; the preflight catches it when `DEMO_INBOUND_FACILITATOR_URL` is set |
| API down, or its path wrong | `preflight: NO-GO: API: …`; without the preflight, scene 3: `quote_failed:offer_unavailable` | no | use the other API (below) |
| Worker dies during its session | scene 5: `UNVERIFIED (no_result)` | yes, one call. The Router had already made and recorded the API call; the proof was lost with the worker | start a new run; the same call cannot be resumed (`executor_session_failed`) |
| Run directory used before | `the run directory already holds a run`, exit 2, nothing touched | no | unset `DEMO_RUN_DIR` or name a new one |
| Mandate expired (15 minutes after scene 1) | `refused before any payment: mandate_expired` | no | start a new run |
| Caps too small for one run | `preflight: NO-GO: Mandate caps: …` | no | raise `DEMO_TOTAL_MAX` / `DEMO_PER_CALL_MAX` |
| Cap reached during a run | the next call: `refused before any payment: total_cap_exceeded` | no | intended behaviour |
| Two runs at the same time | one passes, the other stops at scene 3: `rate_limited` | no | run one at a time |
| zkTLS binary or SRS file missing | the preflight stops before scene 1 and names the file | no | fix the variable |
| Router restarted | nothing; the next run passed | – | – |

After any stop the launcher prints the scene it stopped in and the run directory; `npm run requester -- ledger` there
shows what was reserved or spent.

The call without a proof ends at the Router as `unknown` / `private_session_timeout` 180 s after its purchase. The
verdict stays `verified: false` (`no_bundle`) and the report shows the Router's status.

## Single points of failure

| Dependency | Fallback |
|---|---|
| Third-party test API (`tollbooth-hello-testnet…`) | The own Provider, profile `priv-a-x402-get`: `DEMO_API_HOST=provider-x402-base.subethalabs.com`, `DEMO_API_PATH=/v1/eth/snapshot`, `DEMO_UPSTREAM_PAY_TO` from its 402, `DEMO_UPSTREAM_MAX=10000`, `DEMO_PER_CALL_MAX=12000`, `DEMO_TOTAL_MAX=30000`. 7 of 7 runs passed. And the reverse |
| Inbound facilitator | **Since 2026-12-04 06:25 UTC the demo Router settles through SubEtha's own EVM facilitator** (the one the hosted Router runs, at `router.subethalabs.com/evm-facilitator`); `facilitator.payai.network` (third party) is the fallback, and the reverse. Each is a start script of the demo Router; switching is: stop the Router by its pid, start it with the other script, wait for `listening`. Both directions were run once (verified call each; see `evidence/README.md`). The own facilitator only settles to recipients it allows, so the demo Router now receives at the hosted Router's receiving address; it also refuses payments above 20,000 atomic, which the demo's 11,000 stays under. Its caller token lives in a 0600 file next to the start script and must never be printed or recorded (keep it off screen). The x402.org facilitator is still not an option (its Base Sepolia signer holds about 1e-7 ETH) |
| Local Router (port 8510) | Restart it with its own start script; a run right after a restart passed. Its lifetime purchase limit was raised from 100 to 500 on 2026-12-04 (owner's decision) and 50 are used: about 225 default runs are left |
| Base Sepolia and its public RPC | none; settlement took 1–3 s in every run |
| zkTLS lab binary and SRS file (local) | none needed; the preflight checks them |

Hosts that must be reachable: the Router, the API, the inbound facilitator, a Base Sepolia RPC (the Router's and
`DEMO_RPC_URL`, default `https://sepolia.base.org`).

## Recording-day checklist

1. No other run in the last 3 minutes (rehearsals included).
2. `DEMO_INBOUND_FACILITATOR_URL` and `DEMO_ROUTER_OUTBOUND_ADDRESS` set; run the preflight by hand and read `GO`. With the own facilitator that URL contains its caller token: load it from a file by sourcing a private env file, never type or `echo` it on a recorded screen (leaving the variable unset only skips that one check).
3. One full rehearsal run. Read `verified: true`, then `verified: false`, and open the report it wrote.
4. Wait 3 minutes (or let the launcher wait: it says how long).
5. Record. Do not set `DEMO_RUN_DIR`; do not start a second run while one is going.
6. If a scene stops: read the line under it. It says whether anything was paid and what to do. Wait 3 minutes before
   the next take.

## Not covered

- `demo/run-local.sh` (the synthetic composition) was not run.
- The limits were read from the Router's defaults and from what it refused; another Router may be configured
  differently.
- A facilitator that answers `/supported` but fails to settle was not provoked.
- Why the own Provider answered one paid request with a status other than 200 was not found (the status was not captured). The failed call came 17 s after the previous one; whether closely spaced calls make it more likely is not known.
