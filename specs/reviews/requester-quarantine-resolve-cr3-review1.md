REQUEST_CHANGES

I read revision 5 in full, crash-recovery §3.6, both new files, the tracked changes, and the relevant resume, proof, verification, and lock paths. No files changed. `npm run types` passed. Runtime tests were not run because this session is read-only and the fixtures create files and processes.

The findings below are based on source inspection; the scenarios are concrete counterexamples, not claimed test executions.

**MUST findings**

1. **The preflight can skip a different recorded identity.** [transport-requester-executor.ts:1124](agents/requester/src/transport-requester-executor.ts:1124) deduplicates solely by token. Suppose call 1 records a nonexistent PGID and call 2 records a live, unidentified group, with the same token. The first check can return `empty`; the second is skipped. If the live process has neither the token nor a run-directory argument, the process-list check does not catch it. Cleanup proceeds despite contradictory evidence and without confirming every identity. This also affects the appended prove-lock run.

   Reject conflicting identities sharing a token, or check every distinct complete identity. Add the conflicting-token negative and an identical-identity positive twin.

2. **A retry does not establish the durability of an existing marker.** [transport-requester-executor.ts:1171](agents/requester/src/transport-requester-executor.ts:1171) skips C0 entirely when the marker exists. A previous C0 can rename the marker and fail its home fsync—the implementation explicitly supports that outcome. Retrying then starts C1/C2/C3 without syncing the home. A power loss after the closing states become durable but before H finishes can lose that marker while forbidden held-back plaintext remains.

   Establish marker durability before subsequent protected changes, including when the marker already exists. The existing retry assertion after the injected C0 fsync failure does not demonstrate CR-15.

3. **The marker-write claim is checked before temporary-file work, not immediately before publication.** [transport-requester-executor.ts:763](agents/requester/src/transport-requester-executor.ts:763) checks ownership, then `replaceDurably` opens, writes, fsyncs, and closes the temporary file before its [rename at line 474](agents/requester/src/transport-requester-executor.ts:474). Release or replace the claimed lock during the temporary write—this is directly testable through `fsHooks.write`—and publication still succeeds.

   Revalidate the claim immediately before the rename, inside the publication path. Removal already places its check immediately before unlink.

4. **Contradictory resolution records can publish the wrong destination.** [transport-requester-executor.ts:565](agents/requester/src/transport-requester-executor.ts:565) validates the classification’s vocabulary, but not its meaning:
   - An empty bundle, its matching recorded digest, and a resolution claiming `matches_recorded_digest`/`bundle_ready` pass validation. Fresh classification correctly makes the same evidence terminal.
   - A nonempty matching published bundle can be described as `no_recorded_digest` with destination `failed:cleanup_resolved`; it passes because the recorded-digest comparison is performed only for the published classification.
   - `checked: [null]` also passes the purported record parser.

   Validate the complete record schema and classification consistency before following it. Use the same validation for retention.

5. **Malformed session records can be treated as valid retention instructions.** [transport-requester-executor.ts:1057](agents/requester/src/transport-requester-executor.ts:1057) accepts any string state and does not validate several session fields. For example, a committed-output record whose state is misspelled `"session_don"` passes classification; H removes its recoverable output and lifts the marker. Revision 5 requires malformed execution records to stop with exit 1.

   Validate recognized state shapes and the fields needed to interpret them before preflight/commit. Include malformed-but-parseable records, not only broken JSON.

6. **The mode gate can falsely report “nothing to resolve.”** [resolve.ts:150](packages/toolkit/src/resolve.ts:150) returns exit 4 for a recorded witness/worker mode even when the home contains a cleanup marker or an unconfirmed requester session. The listing can then print that very home as quarantined. This is contradictory evidence, not evidence of no quarantine.

   Do not let mode metadata override quarantine evidence. Reject the contradiction without protected changes, preferably under the prescribed locks.

7. **Two output paths assert facts that have not occurred or been established.**
   - [transport-requester-executor.ts:1266](agents/requester/src/transport-requester-executor.ts:1266) converts failure to inspect the marker into `"exists"`. An inaccessible marker path after partial work does not establish that the marker exists. Add an explicit unknown/unconfirmed-presence result.
   - [transport-requester-executor.ts:1372](agents/requester/src/transport-requester-executor.ts:1372) reports `"removed"` when only a state was published. A decided `prepared` call with no run entries becomes terminal and prints “output … was removed,” although nothing was removed. Report the state change separately.

8. **The claimed foreign-record boundary is not implemented.** [transport-requester-executor.ts:1089](agents/requester/src/transport-requester-executor.ts:1089) adds unconfirmed records to `closing` before checking transport. A foreign-transport record carrying that state is rewritten and cleaned. For held-back requester records, [line 1106](agents/requester/src/transport-requester-executor.ts:1106) checks transport but never witness origin.

   Define and enforce mixed-home behavior. Conservatively reject conflicting records before mutation; silently leaving foreign plaintext while announcing whole-home resolution also needs an explicit specification rule.

**A–E: execution and safety assessment**

The command’s mutation/signal order is:

| Stage | Operations |
|---|---|
| Arguments, configuration, home, mode | Reads only. The early mode result has the problem above. |
| Owner, hire, plan locks | Lock-module initialization/acquisition/takeover: initializer/free directories, baton renames, lock/parent directory fsyncs, stale initializer directory removals. Owner checks can issue `kill(pid, 0)`. |
| Calls, ascending | Acquire `verify.lock`; create/write/fsync `session.lock`. Dead-owner takeover can create the takeover guard, remove/recreate the session lock, then remove the guard. Owner checks can issue signal 0. |
| Prove lock | Read only, including takeover-guard existence and signal-0 owner probe. No acquisition or removal. |
| Classification | Reads only. |
| Whole-home preflight | `confirmGroupGone` can SIGKILL an identified group or identified members, then relist; subsequently the process-list/run-directory check. |
| C0 | Temporary file create/write/fsync/close; marker rename; chmod; home fsync. Temporary cleanup on failure. |
| C1 | Remove resolver temporary leftovers; temporary create/write/fsync/close; exclusive hard link; temporary unlink; call-directory fsync. |
| C2 | Recursive traversal with individual file unlinks and directory removals; call-directory fsync after completed removals. |
| C3 | Execution temporary create/write/fsync/close; rename; chmod; call-directory fsync. |
| H | Optional durable state publication **before** individual removals; then call-directory fsync. |
| C4 | Claim validation; marker unlink; home fsync. |
| Exit/finally | Report while locks remain held; reverse session/verify releases, then plan/hire/owner releases. |

Test-selected pause points additionally write their pause files and block; they are environment-gated and are not ordinary production operations.

I found **no protected syscall before the implementation’s preflight stage returns**. However, finding 1 means that stage does not necessarily satisfy the required whole-home preflight. Findings 2 and 3 independently prevent approval of the durability and ownership gates.

`presentMarkerClaim` has no CLI or product caller: repository references are its definition/static binding and the Q-9 test. It exposes only the write path. `#removeMarker` remains private with one caller. The export is still callable by module consumers; “no current product call path” is the accurate claim.

For ordinary supported failures, successful rename/link/unlink/rmdir accounting distinguishes exit 1 from exit 5 correctly, including partial-tree removal. C4 unlink-success/fsync-failure correctly reports removal rather than a standing marker. The `"absent"` fallback is truthful when inspection establishes absence, but indicates a broken block invariant before C4; it should not substitute for proving CR-15.

Exit 2 precedes lock acquisition. Exit 3 covers busy **and indeterminate/I/O-blocked** locks; its prescribed text is a conservative instruction, not proof that a live holder exists. Exit 4 is sound on the normal no-marker/no-unconfirmed path, subject to finding 6. Exit 0’s claims are not established in the finding-1 scenario.

The normal post-resolution paths are otherwise sound:

- `failed:cleanup_resolved` reaches `#drive`’s terminal return; it does not attach, send, or prove.
- Restored `bundle_ready` reaches existing bundle validation/verification; `#prove` returns the saved bundle without starting a prover.
- `resumeCall` preserves purchase history and does not buy the same call again. New calls after a successfully lifted block are intentionally allowed.
- Held-back states retain the existing resume behavior. Eligible `session_done` output is kept; exhausted/expired output gets a durable terminal state first; decided calls become terminal before removal.
- The `cleanupDecided` addition grants retention only. Local, witness, and worker transport implementations are unchanged.
- Ordinary planning holds `plan.lock` across `reserve`; direct unlocked `reserve` refuses without repairing. Its repair rereads quarantine evidence.

Lock acquisition order and try-once behavior match the specification. Transport-level release attempts continue after a thrown release. The outer release loop does not have that protection, although the production owner-lock API normally returns failure statuses rather than throwing. A competing verifier is excluded by its verify/session lock; another process’s planner cannot reach reservation while this command holds `plan.lock`. Stale/foreign claim checks are otherwise appropriately tied to the home and acquisition token.

**Rulings on decisions (1)–(11)**

1. **Mode gate:** reject as written; finding 6.
2. **`lastState`/`updatedAt`:** accept as consistency metadata accompanying a state write. Amend “changes `session.state` only” to name these explicitly.
3. **Second quarantine:** following an unchanged, valid prior terminal decision is safe in the normal lifecycle, provided current identities are checked again and current bundle/digest evidence remains consistent. Neither destination permits fresh session/proof execution. Specify that `at`/`checked` describe the **original resolution**, not this invocation; unchanged evidence permits reuse, contradictions require exit 1, and the record is never replaced. Findings 1 and 4 must be fixed before relying on this.
4. **Exit 4 before resolution validation:** accept the precedence of §3.3’s explicit “not quarantined” row. Clarify that this is not a general integrity audit of historical resolution records.
5. **`{}` marker → exit 1:** accept; expressly required.
6. **Per-call exit-0 lines:** accept their prescribed vocabulary, but fix the state-only false removal report.
7. **Configuration required:** safe and compatible with the configuration exit category, but unnecessary for the core recovery operation. **SHOULD** document this prerequisite; consider removing unrelated setup dependencies in a separately specified change.
8. **Foreign transport/origin untouched:** reject the implementation claim; finding 8.
9. **Empty before digest comparison:** accept; §3.4 explicitly makes empty files terminal.
10. **Exact run-directory pattern:** accept for directories this transport creates. Malformed or foreign directory evidence must not be advertised as a verified cleanup guarantee.
11. **Additional helpers/seams:** generally accept. No CLI option enables bypasses. Pause points use the existing test guard; clearing `blockedHomes` after durable resolution is appropriate. Fix the marker publication check and listing/mode truthfulness issues above.

**F: tests and remaining verification**

Q-1 through Q-9 all have explicit test groups. There is substantial external evidence: on-disk snapshots, immediate retention assertions, real child lock holders, actual process-list checks, and later verification/audit checks. Many negatives have repaired positive twins.

Coverage is not complete:

- **MUST:** [quarantine-resolve.test.ts:1572](tests/requester-remote/quarantine-resolve.test.ts:1572) uses `transport.resume` on call 1, not the specified real concurrent `verifyCall` of **another** call. Add that case.
- **SHOULD:** label the H and commit exception tests as interrupted-step simulations, not “killed.” They release locks and retry in the same process. They do not establish fresh-process takeover or power-loss durability; those remain CR5 work.
- The negative matrix misses the counterexamples above, particularly conflicting-token identities, malformed semantic records, lost ownership during marker temporary writing, and state-only output reporting.
- The damaged-ledger test has a held-back requester call. With only closing calls, the lazy `decidedCalls()` reader is never invoked; the writer’s unconditional “damaged ledger → exit 1” claim is therefore not established.
- I found no supplied mutation definitions or results identifying the **16 hand mutations**. I cannot verify their execution or whether every mutation was killed.
- I did not verify runtime test results, real resolver kills, or power-loss behavior in this read-only review.

Reviewed files include all eight changed/new implementation and test files, plus the referenced specifications and supporting lock, process-check, ledger, planning/resume, transport, verification, and audit paths.
