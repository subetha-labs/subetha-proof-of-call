REQUEST_CHANGES

- **MUST — `tests/integration/requester-quarantine-resolve.test.ts:498`: plaintext scanning is vacuous for `MAIN`.** `homeOf(MAIN)` is a symlink, but `markerFiles` uses `lstatSync` and skips symlinks (`requester-executor-harness.ts:932–938`). Consequently, this assertion scans nothing for the original home that the requester later resumes. Scan the canonical home path and use the same canonical paths for allowed directories. Add a positive assertion that the prepared retained output contains the marker. The copied homes are scanned correctly; the independent directory and digest assertions still provide substantial coverage.

- **MUST — `packages/toolkit/src/resolve.ts:161`; `tests/integration/requester-quarantine-resolve.test.ts:511`: reconcile takeover reporting before treating silence as the accepted contract.** Ruling **(1): this is a product/specification gap**, not proof that silence is correct. CR-12 explicitly requires reporting, and the resolver specification says it changes none of the lock module’s rules. The prohibition on paths prevents forwarding the existing raw messages; it does not expressly waive reporting. Obtain an explicit specification exception or define sanitized reporting, then test that contract. Disk ownership checks establish takeover, but cannot establish “reported once.” This is a production dependency finding; CR5 should not expand into an unauthorized production edit. The session lock uses the separately retained C1 scheme, so it should not automatically inherit the owner-lock message requirement.

- **SHOULD — `tests/integration/requester-quarantine-resolve.test.ts:152`: narrow temporary-file exclusions.** The global filename regex excludes any `*.tmp-<pid>-<timestamp>` anywhere, including inside retained output. It also filters copies. That is broader than “the command’s own temporary files” and weakens the full-home preservation claim. Restrict exclusions to known resolver temporary paths.

- **SHOULD — `tests/integration/requester-quarantine-resolve-daemon.ts:129,153`: qualify or strengthen the network-guard claim.** The positive probe exercises five entry points, not every guarded API, and the DNS list omits APIs such as `resolveMx`, `resolveNs`, and `Resolver` instances. Current command-path inspection supports offline behavior, but this is not exhaustive evidence that every possible network attempt would be recorded.

The CR5 gate otherwise passes static inspection:

- Kills are real SIGKILLs of separate processes, with pre-kill liveness checks and asserted signal termination.
- Retention, state, marker, lock ownership, and bundle checks occur before retry or requester resume.
- All **31 resolver kill cases** are scheduled: 9 A, 2 A-expired, 13 B, 3 C, 4 D. There are no skips or exception-as-success branches.
- Production pauses follow C0 durability, C1 publication and directory sync, C2 cleanup, and durable C3/H state writes. The H intermediate cases require both the terminal state and retained output. Steps that intentionally change nothing rely on reaching the actual pause; their empty change sets are appropriate.

Ruling **(2): acceptable.** B’s matching-bundle quarantine is explicitly labelled, uses a genuinely published bundle and the product’s `resumeSession`, and injects only the ambiguous recovery answer during preparation. It supplements the real-leftover cases without pretending to be one.

The other preparation choices are acceptable: the clock injection preserves real command execution, locks, recovery checks, and filesystem operations; `gate_opened` exercises the same retention/resume row as `attached`; `recordUnverified` creates the decided fixture through product code; manual marker removal exercises the specified state-only quarantine. Copying prepared homes is sound after leftovers are ended. Omitting acquired lock paths still tests genuine resolver-owned locks and their subsequent takeover; retaining `prove.lock` preserves its preflight evidence.

Reviewed both new files and the relevant specification, resolver, transport, pause, lock, and harness code. `tsc --noEmit` **passed**. I did **not** run the integration suite: this session permits only filesystem reads, while the suite creates homes and process fixtures.

Beyond the findings above, I found no missing mandatory Q-10 scenario. Linux execution, power loss, the bundled binary, `--child`, finer interruption points, system-clock A/B/D runs, and exhaustive live-lock exclusion remain unverified; they should remain explicit limitations, not reported passes.
