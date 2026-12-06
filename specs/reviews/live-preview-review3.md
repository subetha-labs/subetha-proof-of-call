- **Verdict: REQUEST_CHANGES**

- **Findings, most severe first**

  1. **[P2] Busy can expire while the requester still considers the mandate spendable.** `live/preview/server.ts:792,925`  
     The preview releases busy using monotonic time, but requester expiry checks use wall time (`agents/requester/src/policy.ts:135,148`). A backward clock step after admission can therefore leave an uncertain hire eligible to spend after the preview’s 23-minute default deadline. `notAfterMs` bounds mandate creation under the wall clock; it does not resolve this mismatch. Per-run and lifetime amounts remain bounded, but the one-run guarantee fails.  
     **Smallest fix:** detect significant wall/monotonic divergence and disable new admissions pending reconciliation. Alternatively, enforce a corresponding monotonic spending deadline in the requester. Add a test covering both components; the current clock tests only demonstrate that preview busy expires.

  2. **[P2] An accepted POST with an unreadable response is reported as not started.** `live/preview/server.ts:1167–1171`  
     When POST returns `202` but its body is truncated or invalid JSON, `api()` returns `{status:202, body:null}`. This falls through to “The run was not started.” If the run has already finished, reconciliation enables another start without acknowledgement. Unrecognized proxy failures have the same classification problem. I reproduced the `202` case using the actual page script.  
     **Smallest fix:** treat every response other than a validated acceptance or a recognized, structured pre-admission refusal as ambiguous. Test unreadable `202` bodies and proxy-generated errors.

  3. **[P2] Reconciliation loses the ambiguous-start acknowledgement requirement.** `live/preview/server.ts:1143,1155`  
     An ambiguous POST followed by a busy list schedules `reconcile("check")`. Once busy clears, that check enables the button without acknowledgement. Following an active run similarly returns through `"check"` when it finishes. The pure decision function is correct for individual inputs, but its callers discard the necessary history.  
     **Smallest fix:** retain an ambiguity flag across polling and reconciliation, clearing it only through explicit acknowledgement. Test complete transition sequences, not just isolated decisions.

  4. **[P2] Reserved amounts are presented as confirmed payments.** `live/preview/server.ts:1089,1093`  
     The page renders every `reservedCalls` entry as “Paid call” and its `totalAtomic` as “Paid.” The requester explicitly documents that these reservations may never have been signed or paid (`agents/requester-mcp/src/core.ts:1324`). A failed purchase can therefore appear to have moved funds.  
     **Smallest fix:** label these “Call” and “Reserved budget,” and explain that reservation alone does not establish payment. Add a failed-purchase fixture.

- **Carry-overs to record**

  - Round-two fixes: the refusal allowlist matches pre-queue returns; `notAfterMs` is checked after readiness and leaves absent-field behavior unchanged; `answerShown()` applies the final guard; persisted events/outcomes receive deep whitelist validation. Clock safety and page reconciliation remain incomplete as described above.
  - No request-controlled submission parameters, post-ping admission race, raw-result disclosure, or HTML injection path found in the reviewed paths. CSP hashes derive from the served blocks.
  - Deploy the updated requester daemon alongside the preview. Run one preview process per state directory; preserve the state volume; overwrite forwarded addresses at the proxy; set the exact public origin and leave development mode off.
  - Defaults bound exposure to **0.66 test zUSDC**, but do not reserve availability for judges. Multiple addresses can exhaust 60 runs shortly after the first rolling day. Origin checks prevent browser cross-origin submissions, not scripted public use.
  - Hour/day limits remain wall-clock based. Socket operations have finite timeouts, but awaited operations can extend busy beyond its nominal deadline. No permanently stuck busy path was found in the production socket implementation.
  - State growth is bounded by 100 retained runs and the lifetime admission ceiling. Missing or malformed state fails closed.
  - Reviewed all five changed files plus requester admission, socket, hire and expiry paths. **TypeScript check passed.** Read-only page-script probes confirmed findings 2–3. Full tests were not run because they create files and this session is read-only. No files modified.
