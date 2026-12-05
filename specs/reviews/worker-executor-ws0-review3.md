REQUEST_CHANGES

- **Round-2 MUST: resolved under the agreed boundary contract.** The constructor creates no ancestors, and every retry syncs `dataDir` followed by `grants`. Durably provisioning `dataDir` remains a deployment obligation; existence alone does not establish durability.

- **MUST — `witness/src/grant-store.ts:251`: symlink rejection introduces a deployment compatibility defect.** Concrete scenario: `/var/lib/proof-of-call-witness` points to an existing, durably provisioned `/mnt/persistent/witness`. Both existing stores accept this configuration; the new constructor throws `GrantDataDirMissing`, preventing startup once integrated. Recommend **resolve once with `realpathSync`**, validate the resolved directory, and use that resolved path for `grants` and directory syncing. Continue rejecting a symlink at `grants` itself. Add a regression accepting the configured data-directory symlink.

No other round-specific defects found. The far-future regression and operational guidance address the previous availability observation.

Reviewed both implementation files and both test files, plus existing store constructors and deployment configuration. No files changed. TypeScript checking passed.

Could not verify test execution: Vitest’s configuration-cache write was denied by the read-only sandbox. Actual power-loss durability, deployed filesystem behavior, and WS1 integration remain unverified.
