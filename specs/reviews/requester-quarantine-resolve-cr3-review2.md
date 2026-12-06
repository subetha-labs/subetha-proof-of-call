REQUEST_CHANGES

- **MUST — origin changes can make recovery impossible.** `agents/requester/src/transport-requester-executor.ts:1141`, `packages/toolkit/src/resolve.ts:201`, `specs/requester-quarantine-resolve.md:152`. Resolve call 1 under witness A, leaving its permanent resolution record; change configuration to B; quarantine call 2 under B. Configuring B rejects call 1’s resolution record as foreign. Restoring A rejects call 2’s quarantine as foreign. Neither configuration permits recovery, even after every process has stopped. The code follows the amended specification, but that rule needs revision and a regression test covering actual configuration changes.
  
  For a home containing only A’s calls, restoring A could work, but it is not a documented recovery procedure. Merely recommending `poc setup` is insufficient: setup fetches the old witness’s description (`packages/toolkit/src/setup.ts:291`), which may no longer be available. Specify a supported recovery path that preserves evidence and works offline.

Disposition of the eight prior MUST findings:

| Finding | Disposition |
|---|---|
| 1. Identity deduplication | Closed: all four identity members participate, including the prove-lock run. |
| 2. Existing-marker durability | Closed: C0 syncs the home before subsequent mutations. |
| 3. Claim at publication | Closed: rechecked immediately before rename. |
| 4. Contradictory resolution records | Closed: schema and current C3 classification are checked; retention shares that validator. |
| 5. Malformed sessions | Closed: I found no normal product-written session rejected by the stricter validation. Token/digest writes and merges preserve the required members. |
| 6. Mode gate | Closed for product-written evidence: requester mode, unreadable mode, and absent mode with traces proceed to locked inspection; another recorded mode with quarantine evidence returns 1. |
| 7. Output accuracy | Closed: unknown marker presence and state-only endings have distinct output. |
| 8. Foreign records | Original rejection implemented, but reopened for the recovery dead end above. |

The other specification amendments match the implementation. Q-9 now exercises a separate-process `verifyCall` for another call; interruption simulations are accurately labelled.

Reviewed the supplied tracked changes, both untracked files, and supporting mode, session-writing, configuration, and protocol code. No files changed.

Checks: TypeScript (`tsc --noEmit --incremental false`) and `git diff --check` passed. Runtime tests and mutations were not rerun under the read-only constraint. The supplied mutation results remain writer-reported; mutations 25–27 were tested together, not independently.
