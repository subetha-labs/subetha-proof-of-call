REQUEST_CHANGES

| Round-1 finding | Disposition |
|---|---|
| 1. Collector overwrites unreadable quarantine | **Resolved** — collection skips affected keys. |
| 2. Unsafe reads and false absence | **Resolved** — bounded regular-file reads, no-follow open and descriptor identity checks address the reported cases. |
| 3. Quarantine loses identities/ownership | **Resolved** — publication preserves identities and ownership; restart and collection retain the execution when necessary. |
| 4. Lock takeover exceeds budget | **Partly resolved** — sequential takeover fits; concurrent acquisition still exceeds the bound. |
| 5. Lock contents not fsynced | **Resolved** — contents are synced before publication. |
| 6. Unowned basename validation | **Resolved** — validation covers traversal and malformed names on the supported Unix platforms. |
| 7. Mount lifecycle and cleanup | **Partly resolved** — suite lifecycle is fixed; attachment without captured device output remains uncovered. |

- **MUST — `agents/worker-service/src/execution-store.ts:541`: lock contenders can exceed the directory budget.** Start with a dead lock and usage at `execDirBytesMax - 8192`, reachable through ordinary publications. Two processes both pass the accounting check before either writes. Their distinct PID temp files consume 8192 bytes; one then creates the takeover marker at line 555, exceeding the maximum by 4096 bytes. **Fix:** serialize acquisition before creating per-process temporary files, with the serialization entry itself budgeted. Add a synchronized two-process boundary test.

- **MUST — `agents/worker-service/src/execution-store.ts:538`: a crashed lock attempt can prevent automatic restart.** At that same permitted occupancy, a starter writes its temp file and dies before creating the takeover marker. A replacement with a different PID leaves that temp intact; its accounting check now fails with `storage`. It cannot call `removeTemps()` without acquiring the lock. This introduces operator intervention even though the existing lock names a dead process and no takeover marker exists. Same-process restart tests conceal this because they reuse and remove the same PID temp filename. **Fix:** safely reclaim abandoned acquisition temps under serialized acquisition, and test recovery using different process IDs at the budget boundary.

- **SHOULD — `tests/worker-service/storage-check.test.ts:219`: unknown-device attachment cleanup remains incomplete.** If attachment times out after attaching the image but before printing its device, `device` is undefined. Cleanup skips both detach and `hdiutil info`; an attached but unmounted image can therefore survive while its backing directory is removed. **Fix:** query attachments by the image path even without captured device output, detach matches, and confirm absence before deletion.

The additional 8192-byte admission reserve is conservative relative to design 7.1’s published formula; reconcile the documentation and test descriptions, but it does not itself violate the maximum. I found no concrete regression from the no-follow/descriptor checks, regular-file nonblocking opens, or stricter quarantine rules against task 4A’s handling table. Unsupported hard-link filesystems fail acquisition rather than compromise exclusivity.

Reviewed the four supplied source/test files and the relevant design/task sections. No files changed. TypeScript checking passed; focused Vitest execution failed before tests with `EPERM` creating Vite’s config cache.

Could not verify: runtime test results, real multiprocess interleavings, macOS attachment/detachment failures, Linux tmpfs behavior, power-loss durability, or WK2/WK3 integration.
