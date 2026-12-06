REQUEST_CHANGES

One remaining MUST; the original three MUST findings are resolved by inspection.

- **MUST — owner timeout after a zombie observation returns the wrong row.** `packages/runtime/src/owner-lock.ts:584`: if the first read reports a zombie, the next existence probe succeeds, and the next read times out, `acquire` returns `owner_exiting`. The amended specification at `specs/requester-crash-recovery.md:208` explicitly requires an owner-lookup timeout to return `budget_exhausted` immediately. Return that row regardless of `exiting`; add a zombie → timeout test alongside its answering-reader twin. Ownership remains safe, but the reported reason violates the accepted amendment.

Disposition of previous findings:

- **MUST 1 / rulings 1–2 — resolved.** `owner-lock.ts:86,568,603,810`: both production gates are false; readable starts are recorded; equal values yield `busy`; differing values yield `start_unknown` at T7/T13 unless evidence is enabled. T3/T8 remain independent. Existing `u` entries block while the pid exists and permit T8 after disappearance. The real macOS refusal and explicitly enabled twin are present at `tests/runtime/owner-lock.test.ts:1659`.
- **MUST 2 — resolved for static malformed candidates.** `owner-lock.ts:653` checks the complete shape before removing anything. The preservation test at `owner-lock.test.ts:1208` checks removal calls and preserves symlinks, foreign entries, nonempty children and files.
- **MUST 3 — resolved.** `owner-lock.ts:517` retains the reporting set without eviction; `owner-lock.test.ts:1692` exercises 4,396 distinct entries and revisits boundary entries.
- **SHOULD, L-9 qualification and L-2 twins — resolved for the current suite.** The outstanding clock test prevents qualification; all 21 named blocked cases have matching twins. This is a manually maintained qualification list, not automatic discovery of arbitrary future skipped tests.
- **Ruling 3 — contention adjustment resolved; timeout adjustment incomplete** because of the MUST above. Incomplete own identity is retried on subsequent calls.

**Sweep residual: acceptable for CR1’s cooperating-process protocol, not protection against concurrent arbitrary filesystem mutation.** At `owner-lock.ts:661`, replacing the checked initializer directory with a symlink can redirect removal of its `free` child into another directory. Normal initializers and holders do not perform that substitution. Closing this requires operations anchored to opened directory handles, with appropriate no-follow traversal; the installed Node filesystem API exposes no directory-relative `rmdirSync` overload. Rechecking paths would only narrow the race. Document this boundary explicitly.

Additional SHOULD findings:

- **Sweep work is only partly bounded**, `owner-lock.ts:719–724`: eight candidates receive shape checks, but each acquisition still filters the entire parent listing and sorts all remaining candidates. Large directories therefore cause unbounded JavaScript work as well as the acknowledged unbounded `readdir`. Qualify the claim or bound enumeration/selection work.
- **Further specification inconsistencies**, beyond the two already assigned to integration:
  - `specs/requester-crash-recovery.md:113`: CR-1’s exclusions still mention only equal-start pid reuse.
  - `:151`: identity caching needs the incomplete-identity retry qualification.
  - `:253`: contention analysis still promises `busy` for the loser, omitting transient `not_a_lock_directory`.
  - `:267`: “same process asks twice → busy” needs readable, matching identity qualifications.
  - `:320`: the unconditional completion-time promise conflicts with CR-13’s filesystem exception. The 10-second/5-second promises at `:275` and `:278` need the same qualification.
  - `:357`: macOS exec and timezone/locale checks are still described as unverified, conflicting with amended L-9’s reported results.

Rechecked the CR1 review gate: table precedence, named-source takeover/release, age used only for reporting, failed reads never establishing death, final budget checks before takeover, per-acquirer durability, real signal-based kill helpers, and disabled unqualified start-based death paths.

Reviewed all three new files and the specification; changed nothing. `tsc --noEmit` passed. Runtime tests were not rerun because this session is read-only and they create temporary files. Real macOS results, Linux qualification, clock-step evidence and the parent-substitution race were therefore not experimentally verified.
