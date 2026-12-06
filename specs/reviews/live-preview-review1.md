- **Verdict: REQUEST_CHANGES**

- **Findings, most severe first**

  1. **P1 — “Busy” can clear while the requester still runs a task.** `live/preview/server.ts:512, 589–600, 620–636`
     
     Restarting after the daemon accepts a submission but before its task ID is saved marks the run interrupted and admits another. A lost submit response similarly becomes “refused,” although socket timeout/disconnection does not cancel daemon work. A persistence failure during submission or polling also clears busy through `#end`.
     
     **Smallest fix:** preserve an uncertain/in-progress admission across these failures; reconcile it with the daemon before admitting another. Ideally persist an idempotency identifier before submission and recover the task by that identifier. Storage failure should disable new admissions, not imply that daemon work ended. Add tests for each failure window.

  2. **P1 — Missing state silently resets the lifetime budget; rename durability is incomplete.** `live/preview/server.ts:437–458`
     
     An accidentally deleted state file, missing volume, or mistyped state directory initializes a fresh allowance. The implementation cannot distinguish first installation from lost history. Fsyncing the temporary file without fsyncing its parent directory also leaves the rename vulnerable to host/power failure.
     
     **Smallest fix:** require explicit first-time initialization and fail closed when an established deployment lacks its state. Fsync the directory after rename. Document that restoring an older backup also restores an older counter and requires reconciliation.

  3. **P2 — Reloaded state bypasses the claimed output whitelist and meaningful counter validation.** `live/preview/server.ts:440–441, 652–664`
     
     Validation accepts negative/fractional lifetime counts and arbitrary run contents. Persisted `events` and `outcome` are then returned directly. For example, an unexpected field containing `/workspace/internal/file` or a bare key inside an outcome survives the final guard. This requires malformed/local state, not an HTTP write, but directly contradicts the promised treatment of persisted state.
     
     **Smallest fix:** validate the complete persisted schema, including safe integers, timestamps, identifiers and structural invariants; reject malformed state without resetting it. Rebuild nested public objects on load and drop unknown fields.

  4. **P2 — Free text remains a blacklist-based disclosure channel.** `live/preview/server.ts:210–230, 348–352, 921–923`
     
     Worker text such as `Read /workspace/customer/report.txt` or `See tasks/task-a/report.html` passes both checks and is stored and published. The path list is incomplete; arbitrary unlabeled credentials cannot reliably be detected by these patterns either. The daemon’s known-secret guard helps, but does not establish the preview’s blanket “never shown or stored” guarantee.
     
     **Smallest fix:** omit arbitrary worker answer text from the public preview and expose structured, validated answer values. Otherwise explicitly narrow the guarantee to heuristic screening and strengthen/test it; it is not a strict whitelist today.

  5. **P2 — Unset public origin does not enforce an exact origin.** `live/preview/server.ts:958–965`
     
     Comparing `parsed.host` ignores the scheme. For the same host, an HTTP origin can pass a service intended for HTTPS when `Sec-Fetch-Site` is absent. The fallback also accepts URL forms with paths or credentials, and trusts the request’s Host rather than a configured authority.
     
     **Smallest fix:** require `PREVIEW_PUBLIC_ORIGIN` for public operation and compare the exact serialized origin. Keep any development fallback explicitly configured. Test scheme mismatch, malformed origins and missing fetch metadata.

  6. **P2 — A transient fetch failure leaves the page stuck.** `live/preview/server.ts:755–761, 817–850`
     
     Fetch rejection during start leaves the button disabled with “Starting...”. Rejection during polling stops scheduling further polls and also leaves the button disabled. The POST may already have been accepted, making blind resubmission inappropriate.
     
     **Smallest fix:** catch network failures, show a recoverable connection message, and reconcile through the run list/active run before allowing another start. Retry polling with bounded backoff.

- **Carry-overs to record (deployment notes included)**

  - **Fixed inputs:** no request-controlled worker, task, amount, count, data directory or socket path reaches `submit`. The synchronous second refusal check after `ping()` correctly handles concurrent POST admission within one process.
  - **Deployment:** enforce a single preview process/state owner; there is no cross-process lock. Set both proxy configuration variables and have the proxy overwrite XFF as documented. Otherwise visitors share the loopback quota, or an incorrectly configured proxy may permit spoofing.
  - **Exposure:** defaults bound nominal lifetime spending to **0.66 test zUSDC**, but provide no availability guarantee. Multiple addresses can consume 60 runs over a little more than a day under the rolling limits; one address can consume four daily. Failed runs count too. These defaults are reasonable for a disposable preview, but reserve capacity or restrict admission if judges must reliably get a turn.
  - **Timeouts and clocks:** socket operations have finite timeouts, so normal stalled-daemon handling is not indefinitely busy. However, the advertised deadline can overrun during awaited operations. Wall-clock rollback extends busy/quota windows; forward jumps expire them early. Persist each run’s deadline rather than recomputing it from potentially changed configuration, and use monotonic elapsed time within a process.
  - **IPv6:** ordinary hexadecimal IPv6 addresses are grouped by /64. Mixed dotted-tail and hexadecimal IPv4-mapped representations are not normalized consistently; canonicalize parsed address bytes and test equivalent representations.
  - **Persistence:** malformed JSON/unreadable existing files stop startup. Normal history is bounded to 100 runs and acceptance history to the recent day. Failed saves can leave temporary files; failed admission saves also retain incremented in-memory counters despite returning 503.
  - **Web/text review:** CSP hashes are computed from the emitted constants; dynamic text uses escaping or `textContent`, and generated explorer links have fixed origins. No request-driven redirect or server stack disclosure found. Page wording meets the requested terminology and disclosure requirements; retain deployment verification that every party/testnet/separate-instance statement is true.
  - **Tests:** add simultaneous POSTs with a held ping, uncertain submissions, storage failures, missing/corrupt state, clock jumps, IPv6 normalization, chunked/slow bodies and browser network failures. The CSP test at `tests/preview/preview.test.ts:383` does not actually recompute hashes from extracted HTML. The `__proto__` object-literal fixture also does not serialize that property.
  - **Checks/files:** reviewed all three proposed files plus requester socket/server and relevant core code. `tsc --noEmit` passed. Unit tests were not run because they write temporary state in this read-only review environment. No files modified.
