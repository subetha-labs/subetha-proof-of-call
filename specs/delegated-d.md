# Delegated task budgets, variant D: requirements, design, tasks

Status: v1, 2026-12-05 (lane A, formats frozen). Source design: `.claude_workflow/local/delegated-budget-design.md`
(consolidated) and its Codex input `delegated-budget-design-cd-codex.md` (witness-integration worktree, not tracked).
Frozen formats: [`packages/protocol/src/delegated.ts`](../packages/protocol/src/delegated.ts), vectors in
[`tests/delegated-protocol.test.ts`](../tests/delegated-protocol.test.ts). Review (Codex CLI, `gpt-6-astra`,
read-only): `reviews/delegated-d-a-review1.md` REVISE (3 MUST, 3 SHOULD, 1 NIT, all applied), `review2` REVISE
(2 MUST, 3 SHOULD, 1 NIT, all applied), `review3` APPROVE (2 SHOULD, 1 NIT: `intentSha256` kept in
`TreeReservation` and the NIT tests added; the DB-7 recovery-behaviour test belongs to R1, acceptance test 4).

Owner decisions applied (2026-12-05):
- **OD-1** Variant D before the freeze: always-on requester daemon `poc serve`, nested hire with **one** child level.
- **OD-2** The worker-generated per-order key, the sealed envelope to R and the holder-scoped witness read are **cut
  from this build**. R keeps generating every delivery key and supplies results to W as today. G-1 of
  `witness-requirements.md` holds unchanged (no exception). The envelope design is kept in section 9 only.
- **OD-3** Sub-worker ENS names are numbered under the parent namespace: `worker-01.subetha-agents.eth`,
  `worker-02.subetha-agents.eth`, ...; `research.subetha-agents.eth` stays the top worker. Every name is
  configuration (requester config and worker config), never a constant in code.
- **OD-4** The demo runs `poc serve` on the owner's local M1 Mac as the always-on requester. "Offline" in the video
  means the commander's Claude Code session is closed while `poc serve` keeps working.

Everything in `witness-requirements.md` and `witness-design.md` stays in force; this document only adds.

## 1. Summary

A worker (W1) may ask the requester (R) to hire a sub-worker (W2). R resolves W2 by ENS, hires it under a child
mandate carved out of W1's budget, runs and pays W2's calls exactly as it runs W1's (its own `checkQuote`, its own
key, one EIP-3009 per quote, the witness transport, its own verification), and returns W2's outcome to W1 as a
child-result payload. Every payment is checked against the child **and every ancestor** in one fsynced journal append
before R signs. R runs as a daemon (`poc serve`), so the person who started the task can close their session.

Nothing W holds can spend; R signs every payment; SubEtha holds no prepaid balance. These claims stay true.

## 2. Requirements

"Must" unless marked *(cut-able)*; the cut order is section 7.

### 2.1 Daemon (DS)

| Id | Requirement |
|---|---|
| DS-1 | `poc serve` runs the requester as a long-lived process over one data directory: single owner (the existing data-directory lock), started and stopped by the user, graceful stop on SIGTERM/SIGINT (no new purchase starts after the stop request; a call in flight finishes or stays resumable). |
| DS-2 | At start it discovers every unfinished task in its data directory and resumes it from its records (hire records, seq states, journal). Resume never re-charges a reservation, never re-buys a call (`purchase_response_lost` stays as today), never re-hires a bound child. |
| DS-3 | Task submission and status are local only (the existing MCP stdio tools against the same data directory, or a loopback-only socket); no listener on a public interface. G-5 holds: every exchange with S and W is initiated by R. |
| DS-4 | Logs are bounded (size-capped rotation) and never contain bearer values, task secrets, owner keys or decrypted responses. |
| DS-5 | A stale lock (owner process gone) is reported with its pid and age; it is never deleted automatically. |
| DS-6 | The default path (`poc mcp`, `/hire`, local hand-off) is unchanged when the delegated option is off; all existing tests pass unchanged. |

### 2.2 Nested hire (DH)

| Id | Requirement |
|---|---|
| DH-1 | Delegated mode is an explicit option per root task (`delegated: { maxChildren, childNames }` on `hire_worker`, CLI flag on `poc serve submit`); off by default. |
| DH-2 | R sends W the delegated terms (`DelegatedTerms`) as the `delegated` member of `accept_task`, only in delegated mode. |
| DH-3 | W1 may emit `{kind:"hire", seq, ensName, instruction, apiIds, budget:{total, perCall, maxCalls, expiresAtMs}, maxDepth}`. Amounts are decimal atomic units of the mandate's inbound asset. It is a request; W supplies no URL, host, path, amount of a call, key or deadline of a call. |
| DH-4 | R persists `child_bound` (or `child_refused`) for `(parentTaskId, seq, actionSha256)` **before** any network call for that seq (ENS resolution included). The first decision of a seq is terminal (`checkHire` → `HireDecision`): the same action again resumes the bound child, or re-supplies the persisted refusal with its original reason (no new journal line; an identical duplicate refusal line from a crash is idempotent); a different action at a used seq is a `hire_seq_conflict`: no journal line, nothing written to the seq's record and nothing supplied, the seq's persisted decision stands, and R ends the parent's hire with `seq_conflict` (see the note below this table). Bound-after-refused, refused-after-bound and a refusal with another reason make the journal invalid. |
| DH-5 | R refuses a hire (nothing resolved, nothing signed) unless: the parent may hire (`depth < maxDepth`, children < `maxChildren`), `ensName` is one of the configured child names, `apiIds` ⊆ parent's APIs, child expiry ≤ parent expiry, and the child budget fits every ancestor's per-call cap and **remaining** total and call count (`checkHire`). |
| DH-6 | One child level: the root has depth 0, a child depth 1, and a child cannot hire (`maxDepth` of a hire action must be 0). Children run depth-first inside the active root job; at most one child runs at a time per root. |
| DH-7 | R resolves the child name through the existing pinned ENS path (`hire-ens.ts`), hires W2 with a child mandate (`ChildMandate`, `childTaskId = childTaskIdOf(...)`), verifies W2's acceptance and final signature against W2's pinned address, and runs every W2 call with the unchanged `planCall` + witness transport + verification under the child task id. |
| DH-8 | When the child ends (answered, or no answer: refused, timed out, expired, never resolved), R persists the `ChildResult` whole, appends `child_ended`, and supplies it to W1 for the hire seq with outcome `child_result` (idempotent on resume). A child that could not be resolved or hired after `child_bound` ends with `worker.address = worker.block = null`, `no_answer`, no acceptance, no calls and reason `child_unresolved`: no identity is invented. A refused hire is supplied as `refused` with the refusal code. |
| DH-9 | W1's final signature (witness 7.2 text, unchanged) covers the child-result digest through `delegatedSuppliedSha256`; W1's claims may cite a child call as `(childTaskId, callNumber)`. |
| DH-10 | No deadlock: W2 is never enqueued behind W1 on the MCP core's promise chain (`requester-mcp/src/core.ts`); W1's supply and wall deadlines are extended while its child runs (worker-service). Proven by a timeout test with doubles. |
| DH-11 | A child's signed answer is attribution, not verification. The task verdict lists the child section with per-call verdicts; a claim of W1 that cites a child call is checked against R's decrypted response of that child call, exactly like an own call. |

**DH-4 decision (integration, 2026-12-05).** v1 said a conflicting action at a used seq "is answered
`hire_seq_conflict`" to the worker. The only channel from R to W for a seq is `supply_result`, and R always supplies
a seq's persisted decision before asking W for anything new (pending seqs are resumed first). So when W shows a
different action at a used seq, W has already been supplied (or will be re-supplied byte for byte) that seq's decision:
W's service refuses a second, different payload at a supplied seq (`supply_conflict`), and a payload for an unsupplied
seq would contradict the persisted decision in the transcript W signs. Supplying a `hire_seq_conflict` refusal is
therefore either undeliverable or unsafe for the transcript. R instead writes nothing (no journal line, no seq-record
state, no supply), logs `hire_seq_conflict`, and ends the parent's hire with `seq_conflict` (shown as the worker
section's reason in the task verdict). The same end applies to a call at a hire seq and a hire at a call seq (DB-3).
The audit requires every refusal recorded in `hire-seqs.json` to be journaled with the same reason (an unjournaled
`hire_seq_conflict` refusal is a disagreement), matching `validateHireSeqs`.

**Integration review (Codex CLI, `gpt-6-astra`, read-only).** `reviews/delegated-d-integrate-review1.md` REVISE
(4 MUST, 2 SHOULD, 1 NIT: all applied except the subprocess-kill restart test), `review2` REVISE (1 MUST, 2 SHOULD:
applied; socket-level restart after `worker_gone` added), `review3` REVISE (1 MUST applied: root acceptance progress
also from hire records and the journal; 1 SHOULD: a real process-kill restart test, beyond the exception-based
crash tests of `delegated-recovery.test.ts`). **That SHOULD is closed** (2026-12-05,
`reviews/delegated-d-killtest-review*.md`): `tests/integration/delegated-kill.test.ts` runs `poc serve` as its own OS
process (`tests/integration/kill-daemon.ts`: the real `startServe`, `RequesterCore` and pinned-MCP `ensHireSeam`)
against two real `sub-hire` worker services over loopback TLS, with the Router double, the clock, ENS and the gateway
double in the test process so they survive the kill. It SIGKILLs the daemon at eight named points of the child's hire
and call (after `child_bound`, after `tree_reserved`, after `call_reserved`, after `call_signed`, after the purchase
returned but before its hand-over is written, after the hand-over is written, after `child_ended`, before the
child-result supply) and at three points of a delegated ROOT call (after `tree_reserved`, `call_reserved`,
`call_signed`; the child's name does not resolve, so W1 calls the API itself). It checks the records at the kill,
then restarts as an operator would (the stale data-directory lock refuses the start; after removing it by hand the
next start reports the per-home locks and does not resume; after removing those the next start resumes) and asserts:
the hire ends `done`, no payment id is purchased twice and nothing beyond what the point allows, no signature after
the restart, one `child_bound` / one child home / one `accept_task` at W2 / one resolution, the pre-kill journal
unchanged and one `tree_reserved`, the reservation identities agree between the journal and the node ledgers (both
ways), the documented call end (verified; `reservation_interrupted`; `not_signed`/`interrupted`;
`uncertain`/`interrupted:<Router status>`), W1's signature valid and `auditDelegated` with no disagreement. No product
defect was found. These process-kill cases supplement the exception-based crash tests of
`delegated-recovery.test.ts` (which keep covering the refusal-before-supply and post-supply boundaries); they do not
replace them.

**Test-only pause hook.** `packages/runtime/src/test-pause.ts` (`testPausePoint(name)`, called at those points in
`plan-call.ts` and `child-runner.ts`) blocks the process exactly when the environment holds all of `NODE_ENV=test`,
`POC_TEST_PAUSE_AT=<that point>` and `POC_TEST_PAUSE_DIR=<an existing absolute directory>` (whoever set them, an
inherited environment included); otherwise it costs one environment read and does nothing. `poc serve` and `poc mcp`
never set `NODE_ENV=test`; never set these variables for a real requester.

### 2.3 Budget tree (DB)

| Id | Requirement |
|---|---|
| DB-1 | One journal per root task (`tree.jsonl` in the root home), append + fsync per line (as `ledger.ts`), single writer (the daemon), strictly parsed (`parseTreeEvent`); an unreadable or inconsistent journal stops R for that tree (`treeStateOf` throws on any history the writer could not have produced: underived child id, a child wider than its parent, a second decision at a hire seq, a node over a limit, a repeated `(node, seq)`/`(node, callNumber)`/order id, an unknown or repeated `child_ended`). |
| DB-2 | Before signing any payment of any node, R runs `checkTreeReservation` and appends `tree_reserved` with the root-first `path` **in one critical section with no await between check and append**. The reservation charges the quote total and one call to every node of the path. |
| DB-3 | Checked at every node of the path: API allowed, node not expired, total ≤ perCall, consumed + total ≤ total, calls + 1 ≤ maxCalls; no node of the path has `child_ended`; the order id unused in the whole tree. A task's seq numbers are one namespace: a seq used by a hire (bound or refused) is never reserved for a call and vice versa (each child has its own seq namespace). |
| DB-4 | Reservations are never removed; an uncertain call stays charged. Binding a child reserves nothing: the parent, its siblings and the child share each ancestor's remaining budget, and every call is re-checked. |
| DB-5 | The per-home `ledger.jsonl` events and the existing `checkQuote` of the node's own mandate run as today; the tree check is in addition, never instead. |
| DB-6 | Hire actions are bounded independently of calls (`maxChildren` per task) so zero-call recursion cannot bypass the call limit. |
| DB-7 | Resume reconciliation by `(node, seq)`. Order per call: `tree_reserved` (journal) → `call_reserved` (node's `ledger.jsonl`) → sign. Before planning any resumed worker request, R looks up `reservationOf(state, node, seq)`. (a) Hit and the node's ledger has `call_reserved` for that `callNumber` with the **same** `orderId`, `quoteId`, `paymentId`, `intentSha256` and `total`: resume that call exactly as today (`plan-call` resume; never a new order); any mismatch stops R as journal corruption. (b) Hit and no `call_reserved`: nothing was signed (signing follows both appends); the call ends terminally as `failed` with reason `reservation_interrupted`, stays charged, and is supplied to W as such; it is never planned again. (c) No hit: plan normally (a per-home `call_reserved` without a tree line cannot occur in delegated mode and stops R as journal corruption). `checkTreeReservation` refuses a second reservation for the same `(node, seq)` or `(node, callNumber)` (`tree_seq_reserved`), and `treeStateOf` rejects a journal containing one. |

### 2.4 Live page and docs (DU) *(cut-able: UI only)*

| Id | Requirement |
|---|---|
| DU-1 | `/hire` gains a nested option (top worker hires one numbered sub-worker) and shows the tree (child identity, child calls, verdicts). |
| DU-2 | README and docs state the claims and non-claims of section 6, including that the demo requester is `poc serve` on the owner's Mac. |

## 3. Design

### 3.1 Daemon lifecycle (`poc serve`, lane R1)

```
start → take data-dir lock (fail if held; report stale lock, never delete) → load config (childNames etc.)
      → scan homes: for each root with an unfinished hire record → enqueue resume
      → serve local submit/status → run root jobs one at a time (existing queue), each job runs its children depth-first
stop  → stop accepting, stop starting new seqs, wait for in-flight step boundary (bounded), release lock
```
Resume order inside a root: journal → per-home ledgers → hire records; a child with `child_bound` and no `child_ended`
is resumed (same `childTaskId`), never re-hired.

### 3.2 Formats (frozen; `delegated.ts`)

| Format | Who writes / reads | Digest |
|---|---|---|
| `DelegatedTerms` (`subetha-delegated-terms-v1`): rootTaskId, depth, maxDepth, maxChildren, budget, childNames, parent? | R → W in `accept_task.delegated` | `termsSha256` |
| `HireAction` (`kind:"hire"`) | W → R in `next_action` | `hireActionSha256` = sha256(canonical JSON) |
| `ChildMandate` (`subetha-child-mandate-v1`) | R (own record; the child home's `mandate.json` is derived from it) | `childMandateSha256` |
| child task id | R | `c-` + 32 hex: sha256(lp(`subetha-child-task-v1`)‖lp(root)‖lp(parent)‖lp(seq)‖lp(action digest bytes))[0..16] |
| `ChildResult` (`subetha-child-result-v1`) | R → W1 in `supply_result` (`outcome:"child_result"`, `child`, `childSha256`) | `childResultSha256` |
| delegated supplied rows | R and W1 | `delegatedSuppliedSha256` (equals `suppliedSha256` without child rows) |
| delegated claims (`childTaskId?`) | W1 | `delegatedClaimsSha256` (equals `claimsSha256` without child claims) |
| `TreeEvent` (`subetha-tree-v1`): `tree_root`, `child_bound`, `child_refused`, `tree_reserved`, `child_ended` | R1 (journal) | — |
| `subetha.delegation` ENS text `{"version":1,"maxDepth":1}` | optional, advertises only | — |

Canonical JSON is witness design section 7's. Child orders use today's `deriveOrderId(childTaskId, callNumber,
random16)` and today's `checkQuote` against the child home's mandate: **no order-id adapter**.

"Signed child-result payload": the payload carries W2's signature over its own answer (verified by R:
`answerSignatureValid`), and W1's final signature commits to the payload digest. R does not add a signature of its
own (its funding key signs payments and execution requests only).

### 3.3 Per-call flow (nested)

```
W1 next_action → {kind:"hire", seq:k, ensName:"worker-01.subetha-agents.eth", apiIds:[a], budget, maxDepth:0}
R: parseHireAction → checkHire (journal state, configured childNames) → append child_bound (fsync)  [or child_refused → supply refused]
R: resolve worker-01 at block B (pinned path) → accept_task(W2, child mandate, terms depth 1) → verify acceptance
W2 next_action → {kind:"call", seq, apiId}
R (child home): keygen (R's key, as today) → quote → checkQuote(child mandate) → checkTreeReservation([root, child])
   → append tree_reserved (fsync) + ledger call_reserved → sign EIP-3009 → purchase → finalize → execution request
   (step 9 unchanged) → collect → attest → decrypt → verdict → supply_result to W2 (text)
W2 get_result → verify signature → ChildResult persisted → child_ended → supply_result to W1 (child_result)
W1 get_result → signed answer over its transcript incl. the child-result digest → task verdict with child section
```

### 3.4 R's records of delegated hires (shared by R1 and R2)

Frozen as types in `delegated.ts` (`HireSeqRecords`, `HireSeqHistoryState`); witness.ts `HireRecord`/`SeqRecord`
stay unchanged and keep describing call seqs only.

```
<root home>/
  tree.jsonl                       journal (DB-1), root home only
  hire.json, ledger.jsonl, calls/  as today (root's own calls)
  hire-seqs.json                   HireSeqRecords of the root's hire seqs (0600, whole-file write + fsync + rename)
  children/<childTaskId>/          a full home with today's layout (mandate.json derived from the child mandate,
    child-mandate.json             hire.json, ledger.jsonl, calls/<n>/), plus the canonical ChildMandate
    child-result.json              and the canonical ChildResult (written before child_ended)
```
Hire seq history, each state persisted before the step it names: `received` → `refused` | `bound` →
`child_started` → `child_ended` → `supplying` (whole payload) → `supplied`. R2's audit reads `tree.jsonl`,
`hire-seqs.json` and each child home; it never writes them.

### 3.5 Lane notes
- R1 adds the tree check next to the existing reservation in `plan-call.ts` (a hook the child runner passes in), so
  root calls in delegated mode are charged to the root node and child calls to `[root, child]`.
- W: `hireWorker(...)` on the brain port mirrors `callApi()` (publish action durably, wait for supply); the
  deterministic test brain issues one hire and then cites the child call.
- I (witness) has no work in this build.

## 4. Acceptance tests

Doubles (`tests/integration/delegated-*.test.ts`, owned by R1 unless noted):
1. Hire outside API set, over a per-call cap, over remaining total/calls, expiry after parent, depth > 0, too many
   children, a name not in `childNames` → refused, nothing resolved, nothing signed (refusal supplied to W1).
2. Sibling and parent calls near exhaustion cannot exceed any ancestor; counters asserted independently per node.
3. Repeated hire seq resumes; conflicting action at the same seq is `hire_seq_conflict`: nothing journaled or
   supplied, the persisted decision stands, the parent's hire ends `seq_conflict` (DH-4 decision).
4. Crash after `child_bound`, after `child_refused` (before its supply), after `tree_reserved` but before
   `call_reserved` (DB-7 b: `reservation_interrupted`, still charged), after `call_reserved`, after child supply:
   restart of `poc serve` gives no second purchase, no second reservation and no second child (same `childTaskId`).
   For DB-7 (b) assert the terminal `failed`/`reservation_interrupted` supply, unchanged charges and zero planning or
   signing calls; for (a) assert that a mismatch of any identity field (including `intentSha256` alone) stops R.
5a. Child whose ENS name does not resolve after `child_bound`: `child_unresolved` result supplied, nothing signed.
5. No deadlock with W1 waiting on its child (timeout test); W1's supply deadline extended while the child runs (W).
6. Option off: every existing test unchanged; `accept_task` carries no `delegated` member.
7. Protocol vectors and parsers: `tests/delegated-protocol.test.ts` (lane A, done).

Real (gate 12/05 20:00): `poc serve` on the owner's M1 Mac; the commander session closed; `research.subetha-agents.eth`
hires `worker-01.subetha-agents.eth`; one verified paid call by W2 through the public witness; R verifies; W1's
signed answer cites the child call; one refusal case; restart of `poc serve` mid-child resumes without re-buying.

## 5. Lanes (one owner per file)

| Lane | Owns | Tasks |
|---|---|---|
| A | `packages/protocol/src/delegated.ts`, `packages/protocol/src/index.ts`, `tests/delegated-protocol.test.ts`, `specs/delegated-d.md`, `specs/reviews/delegated-d-*` | formats, vectors, spec (done); answers format questions; final review rounds |
| R1 | `agents/requester/src/{hire,hire-ens,ledger,plan-call,policy}.ts`, new `agents/requester/src/budget-tree.ts`, new `agents/requester/src/child-runner.ts`, `packages/toolkit/**` (`poc serve`), `agents/requester-mcp/**`, `package.json`, `tests/integration/delegated-*.test.ts` | journal I/O over `treeStateOf`/`checkTreeReservation`/`checkHire`; child runner (depth-first, no queue deadlock); child homes and mandates; `poc serve` lifecycle (DS-1..6); configured `childNames` |
| R2 | `agents/requester/src/{audit,task-verdict,report,task-report}.ts`, `tests/requester-remote/delegated-audit.test.ts` | child section in the task verdict; audit traverses the child graph (re-verifies W2 signatures, child calls, claims citing `(childTaskId, callNumber)`) |
| W | `agents/worker-service/**`, `agents/worker/src/{agent,brains}.ts`, `packages/identity/**`, `tests/worker-service/delegated-*.test.ts` | `parseDelegatedAcceptInput`; `hire` action + `hireWorker` port; `child_result` supply → brain; deadline extension; delegated supplied/claims digests in the final signature; deterministic sub-hire brain; worker config of own names (`worker-01...`) |
| U | `live/src/hire.ts`, `live/src/server.ts`, page assets, `README.md`, `docs/**` | `/hire` nested option and tree display (DU-1); claims text (DU-2); runbook for `poc serve` on the Mac |

Removed by OD-2: lane I (holder-scoped read), the envelope parts of W (keygen + seal, scoped read + decrypt) and of R2
(Grumpkin check, envelope open).

## 6. Claims and non-claims

Claims: "Your requester service checks policy, durably reserves budget and signs every payment." "You can close your
session; your requester service keeps working on your machine." "Workers can ask for sub-workers; your requester
resolves them by ENS and enforces every ancestor's budget before signing." "Workers hold no funding key and no
redeemable spending authorization." "SubEtha holds no prepaid user balance." "A sub-worker's answer is signed by its
ENS key; only the calls your requester verified back any claim."

Non-claims: new paid calls stop when `poc serve` stops (in the demo it runs on the owner's Mac, which must stay on);
the budget does not protect against compromise of the daemon's funding key; workers can exhaust an authorized budget
with useless calls or sub-hires; SubEtha's executor sees plaintext (unchanged); a child's signed answer is
attribution, not verification; a worker brain is not resumed after a worker restart (unchanged); zUSDC is not shown
in the nested flow unless actually run; one child level only.

## 7. Gates and cut order (JST)

- **12/05 12:00** formats frozen (this document + `delegated.ts`); nested runner on doubles without deadlock.
- **12/05 20:00** real W1 → W2 hire with one verified call, `poc serve` on the Mac, commander session closed.
- **12/06 04:00** hard cut: restart/duplicate/budget-race tests green, no open spending or binding defect; otherwise
  the option is disabled and the docs describe it as designed, not shipped.

Cut in order: ENS `subetha.delegation` record → `/hire` nested UI (keep CLI and video) → second child name
(`worker-02`) → parallel/concurrent anything (never in scope). **Never cut:** ancestor accounting before signing,
payment uniqueness, evidence binding, no regression of the default path, the disclosures.

## 8. Refusal codes

`DELEGATED_ERRORS` in `delegated.ts`: `hire_not_allowed`, `hire_depth`, `hire_children`, `hire_api_not_subset`,
`hire_budget_exceeds_parent`, `hire_expiry_after_parent`, `hire_seq_conflict`, `hire_worker_not_allowed`,
`hire_action_invalid`, `child_unresolved`, `child_timeout`, `reservation_interrupted`, `order_id_reused`,
`tree_seq_reserved`, `tree_child_ended`, `tree_total`, `tree_per_call`, `tree_max_calls`, `tree_expired`, `tree_api`, `tree_path`.

## 9. Future (not built): worker-generated keys, sealed envelope, holder-scoped read

Recorded so it can be built later; nothing below exists in code, and no claim may refer to it.

- **Keys.** W runs `payer-keygen` per order (orderId = `deriveOrderId("subetha-delegated-v1/" + taskId, seq,
  random16)`, an adapter in `checkQuote`), keeps `secret.json` (`{sk, pk}`, the lab's `PayerSecret`) and sends R the
  public part `{orderId, random16, payerPk}`; R builds the GET skeleton order itself, so W never learns the target
  before the call.
- **Envelope.** W seals the canonical secret bytes `{"sk":…,"pk":{"x":…,"y":…}}` to R's per-task X25519 audit key:
  `0x01 ‖ ephPub(32) ‖ AES-256-GCM ciphertext ‖ tag(16)`; key and nonce = HKDF-SHA256(ikm = X25519(eph, audit),
  salt = ephPub ‖ auditPub, info = `subetha-envelope-v1/aes-256-gcm`, L = 44); AAD = canonical JSON of {version,
  taskId, seq, orderId, payerPk, coreSha256, recipient}. The invocation core is hashed first, then sealed, then W signs
  a statement over core sha256 and envelope sha256 (no digest cycle).
- **Check before payment.** R opens the envelope, requires the canonical plaintext, `pk == payerPk`, and `sk·G == pk`
  on Grumpkin (the lab's `payer-decrypt` does not check it; a TS check with differential vectors is needed), then
  pays. A bad envelope is refused before anything is paid.
- **Holder-scoped read.** R's execution request v2 names the holder address and the envelope digest; W reads its own
  execution by order id with a holder-signed, short-lived request and decrypts itself, so it can use results if R
  stops after admission.
- **Cost.** G-1 gets an exception: W receives the final order, which contains the spent payment header (a bearer
  until it expires). W can keep or share the plaintext; R cannot detect it.
