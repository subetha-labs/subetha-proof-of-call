VERDICT: REVISE

- **must — `live/src/limits.ts:101`, `live/src/service.ts:77`: spending survives crashes; reservations do not.** Start a paid run, then crash/restart after signing but before settlement: the reservation disappears, and startup deletes the requester ledger before reconciliation. Repeated interruptions can exceed both advertised budgets. Persist reservations before accepting runs; recover unresolved reservations conservatively before deleting working files; block spending if persistence fails.

- **must — `live/src/runner.ts:163`, `live/src/runner.ts:251`: missing stdout is treated as proof of no payment.** If `plan-call` pays and then times out, crashes, or emits incomplete JSON, `paid` stays false and `spent` stays zero. Even a subsequently readable ledger showing consumption is ignored because settlement is conditional on `paid`. The budget is refunded and the page says nothing was paid. Always reconcile ledger consumption independently of stdout; retain the reserved cap when payment status cannot be established.

- **must — `live/src/server.ts:205`, `live/src/server.ts:220`: GET and HEAD trigger spending.** `HEAD /api/start?scenario=verified&confirm=yes` reaches `start`; link scanners and GET fetchers can also purchase merely by inspecting a URL. `confirm=yes` is a constant, and missing fetch metadata defaults to acceptance; same-site browser requests also pass. Make GET/HEAD side-effect-free and require POST for paid runs.

- **should — `live/src/steps.ts:96`, `agents/worker/src/work.ts:185`: timeout does not terminate the process tree.** The 150-second outer timeout kills the worker CLI while its native proof process can remain alive; its 900-second timeout was maintained by the now-dead parent. Subsequent runs can overlap orphaned CPU/memory-heavy processes. Terminate the entire per-run process group, escalate to SIGKILL, and await termination before cleanup or another run.

- **should — `live/src/main.ts:54`, `live/src/service.ts:194`, `live/DEPLOY.md:91`: stopping drains the queue, not just the current run.** Queue paid runs, then invoke the documented pause/restart: `idle()` continues launching queued purchases until empty or the five-minute forced exit. Add a stopping state that rejects creation and cancels unstarted runs, settling their reservations durably.

- **should — `live/public/app.js:86`, `live/public/app.js:101`: unknown settlement is presented as certainty.** A successful API payment followed by proof/verification failure can lack `outboundTxUrl`, yet the page says “none: the API was not paid.” Conversely, signing alone becomes “had paid the Router.” Distinguish signed/possibly settled/confirmed settlement; display “not recorded; payment status unknown” unless nonpayment is established.

- **should — `live/src/server.ts:104`, `live/DEPLOY.md:29`: proxy trust is deployment-wide, without peer validation.** If `LIVE_TRUST_PROXY=1` and the backend is directly reachable, arbitrary final XFF values bypass address limits. The documented append-only trusted-proxy topology avoids this, but code does not enforce it. Restrict trusted peers and backend reachability; provide an exact proxy configuration and verify spoofed incoming XFF cannot change the selected address.

- **should — `live/src/guard.ts:14`, `live/src/runner.ts:193`, `live/src/service.ts:106`: the output guard is only literal substring detection.** An upstream response containing sensitive material split across short JSON fields can enter `workerReport` without matching the complete secret; HTML escaping likewise changes matching bytes. Dynamic bearer/owner/order values are not registered, and public records are saved before guarding. No direct visitor-to-key disclosure was found, but the blanket secrecy claim is unsupported. Keep sensitive-source data out of public fields, validate before persistence, and describe the guard as supplementary detection.

- **should — `live/src/service.ts:210`, `live/src/service.ts:220`: pacing storage grows indefinitely.** Every paid attempt appends notes; every subsequent pacing check synchronously reads and parses the entire history. Run retention does not prune this file. Compact expired entries atomically while preserving active sessions and the current quote window.

- **should — `live/src/server.ts:147`, `live/DEPLOY.md:85`: availability controls are incomplete.** One client can occupy all 200 SSE slots for up to ten minutes; ordinary HTTP connections have no application-wide cap, and the unit sets no memory/task limits. Add per-address SSE limits, proxy connection/request limits, and measured systemd resource limits that leave capacity for the co-hosted Router.

- **should — `tests/live-service.test.ts:123`, `:243`, `:308`; `tests/live-server.test.ts:121`, `:237`: tests miss the spending failures.** Purchase failure retains structured `signed:true`; restart coverage uses completed spending or a rewritten refused record; malformed stdout is tested only on `ledger`. Add paid-ledger/no-stdout, crash-before-settlement, HEAD-no-side-effects, shutdown-with-queue, and descendant-termination tests. Existing assertions are meaningful but do not establish these guarantees.

Clean — command injection: `live/src/steps.ts:118` uses fixed executables and argv arrays; visitor values cannot supply standalone CLI flags or shell syntax; the service does not invoke `run-demo.sh`.

Clean — path traversal: fixed static-file mapping, server-generated 12-hex run IDs, and matching report-route validation prevent visitor-controlled filesystem traversal.

Clean — visitor-directed SSRF/payment: fixed paid targets and recipients; exact policy matching; refused hosts reject ports/userinfo/trailing dots/encoding, and dot-segment paths remain unequal strings. Refused planning removes the funding key and replaces Router credentials/address with offline values.

Clean — concurrency and arithmetic within one process: synchronous reservation precedes queueing; execution is serialized; public amounts are not visitor-controlled, and configured budgets use bounded decimal strings and BigInt.

Clean — HTML/JS injection: page rendering uses `textContent`; reports escape interpolated values; transaction URLs use fixed explorer prefixes and validated hashes; page/report CSPs prohibit injected inline scripts.

Clean — ordinary error/privacy paths: raw child stderr is discarded; HTTP errors are fixed text; visitor addresses are absent from persisted run records. Addresses remain in the in-memory limiter.

Clean — basic request bounds: 2 KB URL/body limits, configured header/request timeouts, global SSE count/lifetime limits, and finished-run retention exist.

Clean — presentation/health scope: Router trust and proxy-mode limitations are explicit; live runs are distinguished from saved evidence; `/healthz` is correctly documented as process liveness only.

Reviewed: `live/src/*.ts`, all static assets, both live documents, `tests/live-*.test.ts`, `tests/live-doubles.ts`, and supporting requester/worker/runtime/launcher/preflight code. External Router implementation and native verifier behavior were not independently established.

Checks: `tsc --noEmit` passed. Live tests could not start: read-only sandbox denied Vitest’s `.vite-temp` write. No files changed.
