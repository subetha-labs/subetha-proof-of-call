REQUEST_CHANGES

Five MUST findings block approval. No files were changed.

1. **MUST — Call reports can claim attribution when the ledger disagrees.**  
   `agents/requester/src/report.ts:192` passes the saved verdict directly to rendering; `:91–95` determines attribution without consulting the ledger. Starting with a successful call, remove its `call_verdict` line or change `attributed` to `false`: the call report still prints “verified; worker attributed” and the authenticated-and-connected note. Reconcile the call number, order ID, verification and attribution with the ledger before rendering. Add disagreement tests for **both** reports. Owner: WR3.

2. **MUST — Task attribution ignores the saved attribution result.**  
   `agents/requester/src/task-verdict.ts:82` requires three evidence flags and ledger attribution, but never requires `member.attributed === true`. A saved member `{ attributed: false, grant: true, sessionRecord: true, statement: true }` with an attributed ledger line becomes an attributed task row. This contradicts decision (8), and differs from `attributionLineOf`, which correctly rejects that contradictory member. Require the saved predicate itself and test this case. Owner: WR3.

3. **MUST — Failed verdict recording silently advances the hire.**  
   `agents/requester/src/hire.ts:1037`, `:1045`, and `:1059` discard `recordUnverifiedThenCleanUp`’s result and advance to `call_ended`. For example, another verifier holding `verify.lock` makes recording return `verification_in_progress`; the hire can nevertheless supply `not_verified`, finish, and never retry the missing ending. An inconsistent call record similarly makes both verification and fallback recording fail, yet the seq advances.

   The ordinary planner/resume paths do establish the required reservation and purchase-outcome lines. However, if recording returns `call_not_reserved` or `call_still_being_planned`, these sites also ignore that answer. Preserve resumability or report the inconsistency; do not claim an ending until it is durable. Handle `already_decided` by reading the authoritative result.

   The fourth recording site, interrupted-reservation repair at `:512`, explicitly creates both prerequisite lines but also ignores recording failure before advancing at `:514`. Address that path too. Owner: WR3.

4. **MUST — Resume checks the acceptance text, but not its signature, before new spending.**  
   `agents/requester/src/hire.ts:577–584` trusts the saved `valid` flag. Stop after acceptance, corrupt its signature while retaining the text and flag, then resume: `#acceptanceCurrent` remains true and a new call can be reserved, quoted and purchased. Later `hireEvidenceOf` rejection affects attribution; it does not enforce the acceptance-before-spending gate. Revalidate the signature against the recorded worker address before permitting new calls, while retaining recovery of already-reserved calls. Owner: WR3.

5. **MUST — The per-home selector does not override global mode dependencies when it returns `undefined`.**  
   `agents/requester/src/hire-ens.ts:293–295` spreads global `hireDeps`, followed by an empty object for an ordinary-mode home. With global worker-executor dependencies and `workerExecutorFor(home) === undefined`, those dependencies remain active. An existing ordinary-mode home is refused; a home without a mode record can receive a v2 worker-executor hire despite the selector choosing another mode. When the selector exists, remove the global mode members before applying its result. Owner: WR3.

**SHOULD — Strengthen the tests around these boundaries.**

- `tests/requester-remote/worker-executor-adapter.test.ts:310` checks cleanup only after successful connection/hire paths. Add failed initialization, failed large-client initialization, and thrown-hire cases with explicit close/connection counters.
- `tests/requester-remote/worker-executor-hire.test.ts:583` ends immediately after a reservation refusal. Add a subsequent successful seq to demonstrate continuation and unchanged spending for the refused seq.
- `tests/requester-remote/worker-executor-hire.test.ts:943` omits the contradictory saved `attributed:false` case and call-report/ledger disagreements.
- The body-privacy assertion at `:992` is conditional on the current release state. Explicit state cases would preserve coverage after that constant changes.

The twelve decisions:

| # | Verdict |
|---|---|
| 1 | Accept. Persisting the executor choice and exact v2 task body is appropriate. |
| 2 | Accept the refusal policy. The selector bug above prevents the implementation from consistently honoring it. |
| 3 | Accept the optional interfaces; fix selector precedence and have the coordinator record the additions in 4A. |
| 4 | Accept. Rebuilding candidate texts per pin authenticates the required fields. Treating a thrown acceptance as final is consistent with the stated compatibility rule, including its availability cost. |
| 5 | Requires correction: text/origin/pin checks exist, but signature revalidation before new spending does not. |
| 6 | Accept for the factory’s **per-run pin snapshot**. Lazy digest validation preserves verification without attribution when acceptance evidence is unavailable. This is not hot revocation within an already-created factory. |
| 7 | Accept. The worker-executor branch refuses sub-hires before child resolution or payment and supplies the v2 refusal outcome. |
| 8 | Accept call-row placement; correct both attribution findings above. Coordinator should amend design §9’s placement wording. |
| 9 | Accept. `execution_not_requested` leaves the seq planning and stops resumably without recording an ending. |
| 10 | Accept the additive repair metadata; this mode cannot reach delegated repair in S1. Its ignored recording result still needs correction. |
| 11 | Accept. Warming the large client after standard initialization is confined to this mode. |
| 12 | Accept. Moving body-privacy-dependent non-claims into task-verdict construction implements WR2’s handover and justifies the authorized test-line change. |

On the requested priority checks:

- **Existing modes:** ordinary valid-record paths retain v1 task bodies, target stripping, transport selection and report layout, apart from (12). The selector combination in finding 5 is an exception that must be fixed. The new repair consistency check does not reject well-formed existing-mode records.
- **Money/order/resume:** fresh acceptance precedes reservation and quote; planner refusal costs no budget; reserved calls resume through the new factory transport without repurchase. The blocking gaps are resumed acceptance validation and ignored recording failures.
- **Adapter:** routing is correct: reservation uses standard; execute/state use large; readers come through `workerExecutionPortFrom`. `pinnedFetch` uses `agent:false`, providing a fresh connection per reservation exchange.
- **Cleanup:** the nested `finally` attempts both closes after successful connection, including hire/tool failures. For initialization rejection, the installed MCP SDK’s `Client.connect` invokes `close()` before rethrowing; the lazy wrapper then catches the rejected connection promise. I found no definite connection leak in those inspected paths, but the tests do not establish error-path cleanup.
- **Tests:** external Router, witness, worker and transport counters provide useful direct evidence. The two exception-based interruption tests are acceptable WR3 coverage; they do not prove process-crash durability, which WE1 owns. The sub-hire action test’s “resolver” claim has no resolver counter in that scenario, though the separate delegated-option test supplies one.

The reported contradictions should be resolved as follows:

- **Design §14.2’s existing `checkHire` path:** the explicit new refusal branch is justified. Coordinator updates the design; WR3 owns this S1 implementation.
- **512 KiB text versus HTTP-body limit:** the implementation follows 4A, but HTTP framing makes the effective text allowance smaller. Coordinator should distinguish these bounds explicitly; WE2 must verify the maximum valid bundle through real MCP and the proxy.
- **`child-runner.ts` mode awareness:** defer mode plumbing to WT1 and nested execution to WN1; do not enable nested worker-executor hires in WR3.
- **Requester-executor `reportNonClaims`:** an existing gap, not introduced here. Coordinator should assign a separate reporting fix rather than expand WR3 implicitly.

Reviewed the six WR3 source files, both new test files, the authorized test change, and supporting planner/verifier/transport/SDK code. The six statement-fix files were treated as dependencies, not WR3 changes.

`tsc --noEmit` passed. The prescribed Vitest run could not start: Vite’s config-cache write failed with `EPERM` under the read-only sandbox. Runtime results, real kills, the actual old worker, and proxy integration therefore remain unverified. The supplied tasks document also contains no “From the statement fix” section; it still lists that fix as open, so that requested handover text could not be checked.
