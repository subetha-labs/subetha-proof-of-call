REQUEST_CHANGES

Reviewed all three new files and the approved specification. `git status` confirms exactly those three untracked files and no tracked changes. `tsc --noEmit` passed. No files were modified.

**MUST findings**

1. **Disable macOS start-based death decisions until L-9 is satisfied.** `packages/runtime/src/owner-lock.ts:66–78` enables Darwin using evidence that does not meet the approved gate. The clock-step test remains TODO at `tests/runtime/owner-lock.test.ts:884`.

   Concrete failure scenario: if a supported kernel changes the reported start value of a living owner after clock adjustment, `owner-lock.ts:554` or `:589` declares that owner dead and `:817` steals its baton. Exec and locale tests cannot exclude this scenario. Set `darwin: false` pending qualifying evidence; do not treat the assertion at `owner-lock.test.ts:790` as evidence.

2. **The initializer sweep can delete an entry outside the initializer directory.** `packages/runtime/src/owner-lock.ts:687` selects names by prefix/token alone; `:629–631` then calls `rmdir(<selected>/free)` without checking whether `<selected>` is a symlink.

   Concrete scenario: `plan.lock.init-<32 hex digits>` is a symlink to an unrelated `verify.lock` containing `free`. Acquiring `plan.lock` deletes `verify.lock/free`, leaving an empty, blocked lock directory. The subsequent `rmdir` of the symlink fails, but the damage is already done. No concurrent attacker or replacement race is necessary.

   The same cleanup also removes `free` from a malformed initializer containing both `free` and a foreign entry, before discovering that the parent is nonempty. Validate the candidate as an actual initializer directory and its permitted contents before cleanup; reject symlinks. Add preservation tests alongside the successful cleanup twin. Existing coverage at `owner-lock.test.ts:1100–1124` misses both cases.

3. **Log-once is violated after 4,096 distinct entries.** `packages/runtime/src/owner-lock.ts:524` clears the entire reporting history.

   Concrete scenario: a long-running server reports 4,097 distinct blocked entries and later polls the first unchanged entry. It logs that entry again, contrary to CR-12 and §3.7. Remove the eviction or obtain an explicit specification change. The five-poll test at `owner-lock.test.ts:1515` does not exercise this boundary.

**SHOULD findings**

- **Bound optional sweeping work.** `owner-lock.ts:686–687` processes every matching initializer before `finish()` returns `held` at `:758`, without consulting the acquisition budget. A directory containing many leftovers can exceed the budget even when each filesystem call completes promptly. Make cleanup bounded or defer the remainder; the “individual filesystem calls cannot be interrupted” exception does not explain an unlimited application-controlled loop.
- **Make required L-9 skips fail platform qualification.** `owner-lock.test.ts:829` silently skips the self-before/self-after exec test when `process.execve` is unavailable, while Darwin remains enabled. A green suite on that runtime is not complete L-9 evidence.
- **Make each L-2 negative’s positive twin explicit.** `owner-lock.test.ts:307–355` provides broad negative and positive tables, but not a one-to-one, minimal-change twin for every malformed/unknown-field case. Existing positives defeat “never take over,” but explicit pairing would better discriminate individual predicates.

The remaining code-path audit is as follows:

- **All renames:** `owner-lock.ts:666` publishes this initializer’s temporary directory; `:796` acquires the observed `free`; `:817` takes over the exact owner name judged; `:731` releases this acquisition’s exact owner/token; `:750` rolls back that same owner entry after failed durability. There is no `unlink`. The only `rmdir` is `:631`, used by initialization-failure cleanup and the sweep—the sweep defect above is the exception to the intended naming discipline.
- **Decision order:** `:535–589` implements T1 → T2 → T3/T4 → T5 → T6 → T7 → T8 → T9/T10 → T11 → T12 → T13. Boot precedence is preserved. T3 requires well-formed differing boot IDs and equal known machine IDs. T7/T13 require comparable, differing start values plus the evidence gate. T8, including retries after failed reads and zombie waits, requires `exists()` to return false; the real implementation does so only for `ESRCH` (`:457–463`).
- **Failed reads:** `:567–571` requires a fresh existence check before death; a failed read alone blocks. Timeouts block at `:566`. Final checks at `:813` and `:855` prevent an overdue death judgement from becoming takeover or `eligible`.
- **Clocks:** wall time supplies the recorded timestamp and reported age (`:518`, `:767`, `:808`, `:822`), not death evidence. Monotonic time controls budgets and zombie waiting. No age threshold drives ownership.
- **Durability:** `:696–708` syncs the lock directory and then its parent before `held`. The exemption is local to the module instance and keyed by device+inode, recorded only after both succeed. Another process cannot inherit it through this API. Failed sync attempts rollback before returning `lock_io_error` (`:748–754`). This matches the specified assumption that lock directories remain permanently in place.
- **Live initializer sweep:** for genuine protocol-created directories, removing a live initializer’s temporary directory does **not** create a second holder or lose the published lock. The holder’s destination remains nonempty through atomic baton renames. The initializer subsequently fails its mkdir/fsync/rename and rereads the published lock (`:658–670`). The tests at `owner-lock.test.ts:1127` cover two useful interleavings. This safety argument does not excuse following arbitrary initializer-name symlinks.
- **Stale release:** `:731–736` names only the stale acquisition’s owner entry. After takeover it gets `ENOENT`, logs `lock_lost` once, and leaves the replacement untouched. The injected stale-release assertions at `owner-lock.test.ts:544–549` are direct.
- **Old formats and symlinks:** `lstat` rejects a symlink at the lock path as `old_format` (`:781`, `:838`); regular files are only read for reporting (`:610–620`). Those paths do not mutate the old lock. The top-level symlink test at `owner-lock.test.ts:1282` does not cover the initializer sweep.
- **Scope:** the module performs no protected business operations, signals no owners, and changes no existing integration. CR-6 and product-level CR-7 behavior remain CR2/integration responsibilities.

**Ruling on (1): approve the proposed specification amendment, with a qualification.**

Recording a readable start value while disabling **all start-based death answers** is safe for exclusion: equality returns `busy`; inequality or unreadability returns `blocked`; neither grants ownership. T3 and T8 retain their independent evidence requirements. Apply the gate to both T7 and T13.

This improves live-owner polling, but cannot guarantee `busy` on a platform whose value actually changes: that case still blocks safely. Existing entries containing `u` also remain blocked while their pid exists.

The current implementation follows the literal approved specification at `owner-lock.ts:410` and `:767`; its Linux `blocked` behavior is therefore a specification problem, not an unauthorized implementation deviation. Amend §3.2, L-9, and the corresponding tests together.

**Ruling on (2): the supplied macOS evidence is insufficient.**

On the stated evidence, keep `darwin: false` until a real clock-step test is recorded under the existing specification. A wall-clock sample stored at fork may be stable thereafter, but that is a different proposition from the approved alternative that the value “does not derive from the adjustable clock.”

A summarized reading of an unmatched `main` branch, without checking other writers, also does not establish immutability for supported kernels. A future specification amendment could accept a rigorous, version-matched immutability proof; this evidence is not that proof.

Disabling start-based death loses pid-reuse recovery through T7/T13. T8 “no such process” and T3 “another boot” remain available. Apply amendment (1) to avoid unnecessarily degrading ordinary live-owner polling.

**Ruling on (3): distinguish safe behavior from specification conformance.**

- **Timed-out owner lookup → `budget_exhausted`:** safe and reasonable (`:566`), even if the total acquisition budget has time remaining. Document this early-stop policy explicitly. Identity timeouts are not uniformly propagated this way: `:437–443` converts them to unknown fields, which can instead yield an identity-related block.
- **Initialization steps 1–2 reread an existing path:** safe and useful for the live-initializer sweep race (`:658–662`), but differs from §3.1’s unconditional `lock_io_error`. Amend that wording.
- **Concurrent `readdir` produces malformed-directory blocking:** conservative; no takeover follows. It can cause a transient refusal during valid contention. The test at `owner-lock.test.ts:607` currently assumes every loser gets only `busy` or `start_unknown`, so it can fail on this acknowledged outcome.
- **Filesystem latency:** the implementation cannot promise literal CR-13 wall-time bounds around synchronous filesystem calls. Qualify the specification explicitly; the 250 ms reserve is not a hard guarantee. Separately bound the sweep loop.
- **Duplicated synchronous boot lookup:** acceptable within CR1’s new-files-only scope. It uses the same boot identity source, validates it, and bounds the subprocess (`:386–390`, `:436–439`). The public `readBootId()` is exported; the internal asynchronous loader is not. The synchronous interface is the substantive reason for duplication.

The tests use real separate processes and real SIGKILL (`owner-lock-daemon.ts:132`, `:180–182`), with explicit signal assertions in L-1 and L-10. Injected filesystem exceptions model I/O failure, not death. Replacement-owner, failed-read, malformed-directory, durability, and crash-recovery assertions are substantive; positive recovery cases prevent a universally blocking implementation from passing. L-5 uses repeated concurrent requests but does not force every contender to observe the same initial baton. L-9’s clock test is explicitly unimplemented, and the durability model is a simulation rather than physical power-loss evidence.

I could not verify runtime test results: the suite creates files and directories, incompatible with this review’s read-only filesystem permission. I also did not independently verify the reported macOS runs, kernel-source evidence, clock-step behavior, Linux execution, reboot-stable machine identity, or physical filesystem durability.
