REQUEST_CHANGES

- **Round-1 clock rollback MUST: resolved.** The high-water mark prevents admission after pruning until the clock catches up. The added regression covers that scenario.
- **Round-1 directory durability MUST: partly resolved.** Normal initialization syncs the required directories, but retry after interrupted nested-directory creation still has a durability gap (below).
- **Round-1 symlink-read SHOULD: resolved.** Successful reads now check `grants` with `lstat`; registration inherits that check. The populated-symlink regression covers the reported case.

**MUST — `witness/src/grant-store.ts:247–254`: retry can forget an unsynced ancestor created by the previous initialization.** Start with existing `/base`, and construct `/base/a/b`. Construction creates `a`, `b`, and `grants`, then fails syncing `/base` (or stops before syncing it). Retry before a power failure: all directories exist, so `mkdirSync` reports nothing created. The retry syncs only `/base/a`, `/base/a/b`, and `grants`, and can acknowledge registrations without ever syncing `/base`. A subsequent power failure can lose the `a` entry and the acknowledged store. Require a durably provisioned ancestor boundary and sync through it on retries, or otherwise preserve that initialization obligation. Add a nested-directory failure/retry regression; the current failure test uses only one new data-directory level.

Other change-specific observations:

- A single far-future clock reading can block all registration/attach admission until that time or restart. **The outage is not bounded by the 60-second retry clamp.** The header discloses waiting for catch-up, but explicit operational guidance and a regression would help. This is a fail-closed availability tradeoff, not another MUST.
- Unconditional parent-directory syncing adds a startup requirement: the parent must be openable and support directory fsync, even for an existing store. Unusual mounts or permissions can prevent startup. No supported deployment failure was established here.
- The added `lstat` costs one metadata syscall per successful read. It detects static symlink replacement; concurrent replacement remains outside its protection, accurately disclosed in the header.
- `PublishUncertain` and idempotent session-release guidance now address the integration concerns.

Reviewed both implementation files and both test files; no files changed. TypeScript checking passed.

Could not verify the focused tests: Vitest failed before execution because the read-only sandbox denied its configuration-cache write. Actual power-loss behavior, deployment filesystem compatibility, and WS1 integration remain unverified.
