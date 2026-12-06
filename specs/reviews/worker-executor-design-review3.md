REQUEST_CHANGES

Revision 3 addresses the round-2 findings substantially, but the new startup storage check conflicts with crash cleanup. That is the remaining design-level blocker.

| Round-2 finding | Disposition | Assessment |
|---|---|---|
| 1 — Storage maximum | Resolved | §7.1 requires the capped filesystem, checks it before reservations, separates service-write accounting, and correctly limits polling to early termination. The local override withdraws the maximum and requires loopback. |
| 2 — `attachedAtMs` semantics | Resolved | §§3.3, 5.3 and 8.3 match committed B1: durable publication after successful connection, before the 101. The explicitly narrower attachment predicate is sound. |
| 3 — Collection versus containment | Partly resolved | Collection precedence, persistent quarantine metadata and slot release after cleanup are corrected. The new startup check prevents ordinary crash cleanup, as described below. |
| 4 — Thresholds and harness writes | Resolved | The recursive thresholds preserve downstream floors. Intervals cover the required durable writes through Provider receipt; WX-2a performs those writes. The extra facts read is correctly identified as conservative additional work. |
| 5 — Retention and expiry answers | Resolved | Logical expiry is evaluated at request time, physical deletion has a stated grace, and authentication/expiry precedence and reservation persistence are specified. |

**New finding — MUST — §§7.1, 7.4; WET-8/WET-9: startup rejects the directories recovery must clean.**

**Problem:** §7.1 requires the run root to be empty at startup except for quarantined directories. §7.4 explicitly performs that check **before** loading records and reconciliation, and prohibits deleting anything under a run root that failed its check. An ordinary interrupted execution leaves a directory associated with `cleanup: "pending"`, not an already quarantined directory. It therefore fails `run_root_not_empty`, and recovery is forbidden from removing it even after confirming termination.

**Scenario:** The service crashes after publishing `bundle_ready` but before removing the run directory. On restart, the filesystem is correctly mounted and capped, and the supervisor group is confirmed gone. Nevertheless, the non-empty-root check fails first. The order and session plaintext remain, and the executor cannot complete the recovery promised by §7.4 and WET-9. The same problem affects a hard-switch restart during execution.

**Proposed change:** Separate filesystem identity/cap checks from directory reconciliation. Before reconciliation, validate the mount, device, capacity and accessibility, while allowing residual contents to be inspected. Then reconcile every directory against records, confirm containment, clean owned directories whose groups are gone, and quarantine unknown or ambiguous directories. Evaluate readiness after reconciliation; unresolved quarantine keeps execution disabled. Update WET-8 to distinguish unexpected contents from recoverable crash residue, and make WET-9 demonstrate successful recovery on the required capped filesystem.

The new single-instance lock and additive supervisor-option ownership are reasonable design choices. The operator-resolution command preserves the essential requirement that deletion follows confirmed containment; its command plumbing can be settled in a task brief.

**Task splitting:** Not yet a sufficient baseline because the startup ordering directs an implementer to retain plaintext during otherwise recoverable crashes. After that correction, the design is sufficient for task splitting, subject to recorded WX-1 and WX-2a passes. No further architectural redesign is indicated by this review.

Reviewed the uncommitted revision 3, reviews 1–2, the Wave 2 carry-overs, and committed `witness/src/{gateway,verifier-front,session-store,store}.ts` at `28b8280`. The explicit parser extension, unchanged payer projection, early-byte cancellation, fail-closed stores and 256 KiB retained buffering agree with B1. No files changed; static review only, no tests run.

**Could not verify:** WX-1–4 results, real binary filesystem behavior and storage fit, platform containment/resource-limit behavior, Router credential timing, or maximum-size transport through MCP/Caddy.
