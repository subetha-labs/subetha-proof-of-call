APPROVE

No MUST findings. Two nonblocking SHOULD findings:

- **SHOULD — `tests/integration/requester-crash-recovery.test.ts:314`:** Add exhaustion coverage with attach requests actually sent before successive kills. This loop proves persistent `[1,2,3,3]` accounting, but its wire bound is vacuous. L-18 at `:530–549` supplements it: a real attach after takeover leaves `attachAttempts: 2`. The E1 unknown/404 case (`requester-executor-kill.test.ts:579`) shows two wire attaches counted cumulatively, but uses `planThenKill`, which releases `plan.lock` before death; it does **not** demonstrate two wire attaches across takeover. This is a coverage improvement, not evidence that counters reset.
- **SHOULD — `tests/integration/requester-crash-recovery.test.ts:324–341`:** Apply `heldByDead` before every restart and `lockFree` after every completed recovery consistently. Several new cases omit those checks, so the writer’s “every recovery” description overstates the assertions.

I compared every E1 diff hunk against HEAD. No original downstream money, attach-discipline, accepts, session/prover starts, attest-digest, retention, plaintext, or dead-process assertion was removed or weakened. Removed assertions concern obsolete assisted-recovery states; the saved-verdict byte comparison remains after recovery. The downstream assertions remain reachable.

The CR4 gate is satisfied:

- Request/purchase/accept/start observations come from external doubles and process records. Persisted attempt counters supplement those observations.
- Automatic recovery removes no lock path. The two old-format file removals explicitly exercise the manual migration path.
- No skipped, todo, or focused cases appear in the reviewed test files.
- Negative cases have positive twins in the same file, including the old-format verifier case’s separate killed-verifier twin.
- L-18 checks exact request sequences and authoritative 200/503/404 responses, not merely count bounds.

The concurrency hold is sound: `requester-executor-kill-daemon.ts:252` blocks only after the real takeover rename and durability checks. It leaves contenders racing through actual acquisition; two successful takers would fail the test. In production, both callers can acquire **sequentially after release**, which is different from simultaneous ownership or both taking over the same dead entry.

`resume_only` at daemon `:295` invokes the unchanged public `resumeCall`, exposing its return boundary before separately invoking verification. It preserves the original retention checkpoint without changing product recovery logic. The import guard at `:311` preserves the spawned E1 entry path and prevents process execution on helper imports.

L-19 preserves containment/quarantine. L-20 correctly implements OQ-2’s current default: new planning buys the next call, while retained reservations enforce either the call-count or total-spend bound.

**Yes: accepting the reported passing executions, CR2 + CR4 answer the earlier “hidden regression after takeover” question for the cases these tests execute.** The assertions previously blocked by obsolete expectations remain in place.

Reviewed all three CR4 files, the cited specification, and supporting lock/harness/caller code. `npm run types` and `git diff --check` passed. I did not independently rerun the integration tests or verify the five-run/65-test report: this environment is read-only, and those tests require filesystem writes. No files changed.
