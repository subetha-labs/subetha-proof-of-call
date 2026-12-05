APPROVE

No new MUST defect found in the round-2 changes.

Round-1 dispositions:

1. **Cleanup durability — resolved.** Both owned and unowned already-absent paths now sync the run root. Failed syncs remain unconfirmed; tests cover retries, executor restarts, and operator resolution.
2. **Deadline after durable writes — resolved.** The new checks prevent attach or gate opening after expiry. These returns still execute `finally`, closing the socket/forwarder and stopping supervisors; cleanup separately confirms containment.
3. **Nonce persistence — resolved by the supplied coordinator amendment.** Latch-only persistence retains the one-attempt property. The design document still needs its corresponding editorial update.
4. **Storage classification — resolved under the proposed amendment.** Only runner-observed ENOSPC/EDQUOT produces `run_fs_full`; low free space alone does not.
5. **Boundary tests — resolved in implementation; execution unverified.** All six rejected updates, deadline stalls, failed sync retries, proof-time simultaneous deaths, rename boundaries, and actual `oracle.json` residue are covered.

The probe is created directly inside the owned call directory, with exclusive creation and mode 0600. Normal success and failure paths close and remove it. A process crash, close failure, or unlink failure can leave residue—including allocated space—but that residue remains inside the existing cleanup obligation. Recovery removes the whole owned directory after containment; unsuccessful removal/sync cannot close that obligation. A close/unlink exception can change the reported failure to `storage:runner_error`, but does not bypass cleanup.

The sync seam is available to programmatic callers of `createRunner`; production `main.ts` supplies no override and therefore uses real directory fsync. There is no configuration or request-controlled bypass.

**The narrower storage classification is acceptable without a note field**, provided §7.1 receives the proposed amendment. It records an observed storage refusal, not proof that storage caused the binary’s original failure.

WK3’s implementation is approved with these explicit outstanding assignments:

- Real-binary WET-10: alongside **WE2**.
- Real witness-front TLS interoperability and listening `main.ts` integration: **WE1**.
- Linux validation and host-resource evidence: **WX-3**.

Reviewed the eleven changed files, concentrating on the round-2 changes and their executor/runtime interactions. No files changed. `tsc --noEmit` and `git diff --check` passed.

**Could not verify:** focused runtime tests—Vitest failed before collection with sandbox EPERM. Passing writable-host tests, including capped-filesystem cases, remain required evidence. Also unverified: actual mount teardown, physical power-loss durability, real binary/SRS compatibility, real-witness TLS, listening-service behavior, and Linux/resource validation.
