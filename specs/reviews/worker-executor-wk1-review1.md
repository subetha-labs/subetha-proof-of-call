REQUEST_CHANGES

- **MUST — `agents/worker-service/src/execution-store.ts:977`: collection overwrites unreadable quarantine records.** `#scan()` reports a malformed/unreadable quarantine but omits it from `snapshot.quarantine`. An expired execution beside that file therefore causes `collect()` to publish over it, then delete the execution and bundle. Concrete scenario: a quarantine publication was interrupted before execution removal, and its file subsequently becomes unreadable; collection destroys the unresolved evidence instead of preserving it. **Fix:** skip all collection for keys with unreadable associated files; never interpret omission from the parsed map as confirmed absence.

- **MUST — `agents/worker-service/src/execution-store.ts:489`: reads follow foreign filesystem objects and can report existing entries as absent.** A dangling bundle symlink produces `ENOENT`; directory listing succeeds, so `publishBundle()` can replace that existing entry. A symlink to a readable external record is accepted, while accounting counts only the symlink’s size. A FIFO can block startup, and oversized files are read completely before their size is rejected. **Fix:** require regular, non-symlink files, inspect size before reading, and use a no-follow open plus descriptor validation. An existing directory entry whose target cannot be read must throw.

- **MUST — `agents/worker-service/src/execution-store.ts:1018`: execution-to-quarantine publication can discard slot ownership and containment identities.** After an execution expires, `publishQuarantine()` accepts its key with `holdsSlot: false`, empty supervisors, and a missing/different run token. On restart, the quarantine suppresses the execution as a holder; the slot becomes free despite outstanding cleanup. A subsequent collector pass removes the execution containing the original identities. **Fix:** when an execution exists, require the quarantine to preserve its run token, every supervisor identity, and ownership derived from its cleanup status. Keep the original identity fields immutable on subsequent quarantine updates.

- **MUST — `agents/worker-service/src/execution-store.ts:436`: lock takeover bypasses the byte budget.** Normal size-checked quarantine publications can fill the directory to `execDirBytesMax`. Following a crash, takeover adds `.takeover` and `.tmp` without accounting checks, temporarily exceeding the advertised maximum by two accounting blocks. **Fix:** reserve explicit lock-maintenance headroom in every ordinary write/admission calculation and check lock writes against the total budget. Include these boundaries in accounting tests.

- **SHOULD — `agents/worker-service/src/execution-store.ts:431`: lock contents are not fsynced.** Both initial creation and takeover use `writeFileSync()` without file fsync; syncing the directory does not establish content durability. A power failure can leave an empty/invalid lock requiring operator intervention instead of dead-owner takeover. **Fix:** durably write lock contents before considering acquisition complete; preserve exclusive acquisition semantics.

- **SHOULD — `agents/worker-service/src/execution-store.ts:326`: unowned entry names lack basename validation.** Read-only probes confirmed acceptance of `../outside`, `.` and `..`. Hashing protects the quarantine filename itself, but these values are exported as trusted cleanup targets for WK3. **Fix:** reject separators, NUL, `.` and `..`, while preserving legitimate unusual basenames. Add tests for 255-character names and escaped/non-ASCII names.

- **SHOULD — `tests/worker-service/storage-check.test.ts:179`: mounting occurs outside the test lifecycle and detach failures are ignored.** Loading this module with a test-name filter excluding the capped-filesystem suite can create a mount without running its `afterAll`. Failed/timed-out attachment can also leave an attachment requiring cleanup. **Fix:** acquire mounts inside suite setup, track the attached device, check detach results, and remove the backing directory only after confirmed detachment.

The normal consumption path correctly commits through execution publication before removing the reservation. Ordinary quarantine conversion preserves identities and slot ownership, and durable resolution followed by a crash correctly reconstructs a free slot. Record identity matching also rejects case-only task-ID aliases rather than returning another task’s record.

Decision dispositions, grouped by the supplied topics:

| # | Decision | Disposition |
|---|---|---|
| 1 | Disk-derived slot, retained in memory during operation | **Accept**, subject to quarantine preservation above. |
| 2 | `releaseSlot()` releases live unconsumed reservations | **Accept**; durable `released` state fits task-end/hard-switch behavior. |
| 3 | Reservations retained until expiry + 24 h | **Accept for current S1**: task-wall configuration is capped at four hours; WK2 must enforce task liveness and the mode’s no-subhire rule. This dependency needs an integration test. |
| 4 | Expiry at `>= retainUntil` | **Accept**; matches access ending at the deadline. |
| 5 | Block-rounded logical sizes, without `st_blocks` | **Accept** as the specified accounting model; **reject** omitted lock overhead. |
| 6 | Record-limit accounting includes all three record kinds | **Accept** as conservative admission accounting. |
| 7 | Added strict parsing and immutable execution fields | **Accept**, with the fail-closed gaps above fixed. |
| 8 | Field formats | **Accept in principle**; **reject** unrestricted unowned entry names. State-machine transition validation remains WK2’s responsibility. |
| 9 | PID + host lock and dead-PID takeover | **Accept** the model, including refusing live/reused PIDs; **reject** current durability/accounting implementation. |
| 10 | Store faults block admission while allowing recovery | **Accept**; collection must preserve unreadable evidence. |
| 11 | `checkRunRoot()` identity, cap, accessibility checks | **Accept**. Following a symlink to the actual mount root is consistent with checking the resolved filesystem. |
| 12 | Loopback-only override, including empty origins | **Accept**. An empty allow-list authorizes no witness; WK2 must not interpret it as unrestricted access. |
| 13 | Additive exports, parsers, constants, `close`, `peekReservation`, crash seam, error codes | **Accept**; frozen signatures remain compatible. |
| 14 | Fourth `collect()` counter | **Accept**; additive result member. |

Reviewed files are exactly the four WK1 source/test files. Git status also shows an untracked `node_modules` symlink; it should remain outside the change.

The injected-failure suite exercises meaningful publication/removal sequences, including consumption and interrupted quarantine rewrites. It does **not** enumerate every filesystem boundary: lock operations, file-fsync failures, rename failures, and crash-time loss/reordering of unsynced directory changes are missing. Throwing after rename tests visible process-crash state, not power-loss durability. Add behavioral tests for the findings above rather than relying solely on the seam’s expected event list.

Verification: `npx tsc --noEmit --incremental false` passed. The focused Vitest command failed before test execution with `EPERM` writing Vite’s config cache.

Could not verify: focused test outcomes, real macOS disk-image execution or mount cleanup, Linux tmpfs behavior, APFS behavior, real power-loss recovery, two-process lock races, or WK2/WK3 integration.
