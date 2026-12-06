REQUEST_CHANGES

1. **MUST — `agents/requester/src/transport-requester-executor.ts:270`: cleanup quarantine can be lost across a crash.**  
   `failed:cleanup_unconfirmed` is persisted before the home marker. If R dies between those writes—or the marker write fails—the call remains quarantined, but `reserve()` permits another purchase because it checks only the marker. Recovery at line 303 returns immediately without repairing it.  
   **Fix:** persist the home block before the terminal state, reconcile missing markers from durable cleanup failures before permitting purchases, and test the interrupted-write case.

2. **MUST — `agents/requester/src/transport-requester-executor.ts:150`: process-local queues do not enforce the required exclusion.**  
   Two requester processes verifying different calls in the same home can prove simultaneously; existing `verify.lock` files are per call. For the same call, another process entering `#drive()` can treat an actively owned supervisor as abandoned and kill it. Concurrent record updates also lack protection for attempt counters.  
   **Fix:** add cross-process ownership covering session driving/recovery and a home-wide prove lock. Acquire ownership before recovery can signal anything, and handle abandoned locks conservatively. Test with two requester processes.

3. **MUST — `agents/requester/src/transport-requester-executor.ts:570`: proving can start and continue after its deadline.**  
   `left` is calculated before asynchronous supervisor startup and durable writes. The supervisor starts that relative timeout only when the gate opens. With 100 ms remaining and startup taking 200 ms, the prover starts after `returnBundleBy`; even ordinary startup extends its permitted runtime beyond the deadline.  
   **Fix:** recheck immediately before opening the gate and enforce an absolute deadline in the supervisor. Stop, confirm cleanup, and remove retained output when the deadline has passed. Test expiry during startup and between identity persistence and gate opening.

4. **MUST — `packages/runtime/src/gated-exec.ts:308`: the macOS heuristic can declare a live group empty.**  
   A same-boot clock correction exceeding 120 seconds can make the recorded and current boot times differ beyond the tolerance. If the supervisor and token-bearing executor have died but a tokenless descendant remains, `bearers.length === 0` returns `empty` before inspecting that descendant’s group. Recovery can then delete its files and permit further purchases. The tolerance does not establish a maximum possible clock correction.  
   **Fix:** use a stable boot identity, or treat boot-time differences conservatively when the recorded group still has members. Add coverage for a large same-boot correction with a surviving tokenless descendant.

5. **SHOULD — `agents/requester/src/forwarder.ts:30`: `closed` can resolve before upstream acquisition finishes.**  
   If the local socket closes while `connectUpstream()` is pending, the listener closes and `open` reaches zero. `closed` resolves, although a later upstream can still arrive and require destruction. Tracking an already-destroyed upstream can also miss its previously emitted `close`.  
   **Fix:** include pending upstream acquisition in completion accounting and explicitly handle already-destroyed streams. Test delayed resolution following local closure.

The core sequential latch is otherwise sound: `attach_sent` and its increment are durably written before `req.end()`, retries require a validated view-read `404 session_not_found`, and `session_exists` is terminal. The default HTTPS path retains certificate verification, offers only HTTP/1.1, and does not follow redirects. File ownership matches C1; the two permitted type-plumbing files contain only their one-line changes.

Deviation decisions:

| Item | Decision | Reason |
|---|---|---|
| a — optional supervisor options | Accept | Additive; existing callers remain compatible. |
| b — optional transport options | Accept | Useful test/configuration seams; safe defaults remain. |
| c — `env -i` wrapper | Accept | Fixed shell text, positional arguments, and assignment-like filenames rejected. |
| d — full-width `ps`, ignoring zombies | Accept | Appropriate for identifying processes that can still execute or hold files open. |
| e — macOS 120-second heuristic | **Reject** | Finding 4: it can falsely confirm cleanup. |
| f — exported pause names and cast | Accept | The runtime mechanism supports these names; ownership restriction explains the cast. |
| g — only `group:empty` confirms success | Accept | A kill announcement is not confirmation of completion. |
| h — unusable recovery view becomes terminal | Accept | Matches design 5.5; in-run ambiguity remains recoverable. |
| i — immediate view after internal/non-answer | Accept | A retry still requires the authoritative 404. |
| j — signature lifetime, retry delay, local reasons | Accept | Compatible with the specified limits and outcomes. |
| k — socket-level head counting; interim responses unknown | Accept | Correct approach; add interim-response regression coverage. |
| l — manual quarantine removal | Accept | Conservative policy, subject to fixing marker durability. |
| m — preflight in `reserve` only | Accept | Matches C1’s specified pre-quote hook. |
| n — HTTP for loopback origins | Accept | Uses the committed origin validator; non-loopback HTTP origins are rejected. |
| omitted `sessionResponseSha256` | Accept | Explicitly cut-able RE-8. |
| prove exclusion only within one process | **Reject** | Finding 2 violates the home-wide requirement. |

Reviewed all 11 changed files: the forwarder, transport, transport record types, two type-plumbing edits, gated runtime files, fake executor, front double, and both new test files. Also checked the named specifications, committed wire helpers, filesystem durability helpers, existing supervision pattern, and planner/verifier locks.

`npm run types` and `git diff --check` passed. The tests include real supervisor/parent kills and useful external counters, but several transport crash cases synthesize records or throw exceptions rather than kill R; the full crash matrix remains E1 work. Missing negatives include the findings above, interim 1xx responses, and certificate rejection. The 300–400 ms timing assumptions deserve Linux CI coverage.

I could not verify runtime test results, actual macOS/Linux containment behavior, timing stability, or the claimed first-step authoring order. I did not run tests that write fixtures or artifacts in this read-only environment.
