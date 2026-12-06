APPROVE

No outstanding MUST findings.

- **MUST 1 — resolved:** `packages/toolkit/src/setup.ts:154` preserves an existing worker-executor configuration when no mode is named, except for explicitly acknowledging the public proposal. The 56 preservation scenarios and explicit paths are covered at `tests/requester-remote/worker-executor-toolkit.test.ts:555`.
- **MUST 2 — resolved:** `packages/toolkit/src/mcp.ts:205` fetches a fresh description for new worker-executor hires and rejects unreadable descriptions or changed Router recipients. Tests at `tests/requester-remote/worker-executor-toolkit.test.ts:1076` assert one additional read, no resolution, no commitment and no task directory.
- **SHOULD, reader compatibility — resolved:** `packages/toolkit/src/witness-client.ts:73` distinguishes released 0.1.2 from C3’s unreleased reader.
- **SHOULD, combination count — resolved:** `tests/requester-remote/worker-executor-toolkit.test.ts:270` accurately describes 264 selected combinations and asserts the count.
- **SHOULD, vacuous assertion — resolved:** `tests/requester-remote/worker-executor-toolkit-hire.test.ts:451` checks execution-state activity and exact stored bundle bytes.
- **SHOULD, restart wording — resolved:** `tests/requester-remote/worker-executor-toolkit-hire.test.ts:470` explicitly describes reconstruction in the same process.

The per-hire rule is acceptable. The concern about missing requester-executor disclosures does **not** hold for a configuration created by this setup: `setup.ts:396` prints all `MODE_LINES`, including requester-executor’s machine requirements, costs and failure disclosures, before selecting worker-executor. Design 12 explicitly permits `mode: "requester-executor"` for a new hire. Requiring requester-executor as the configured mode would remove that intended capability. Fresh availability and membership checks apply; transitions into either acknowledgement-required mode are refused. Explicitly naming the already-configured mode remains allowed.

Resume is consistent by inspection: `core.ts:781` records the chosen mode; `core.ts:861` resumes without selecting it again; `mode.ts:380` and `mode.ts:466` select execution wiring from the home’s record.

C3’s unchanged witness-executor → requester-executor setup behavior is acceptable within WT1’s explicit “for the other modes nothing changes” scope. I interpret the rewrite gate as preventing migration caused by introducing worker-executor, rather than retroactively removing C3’s documented setup behavior.

**SHOULD — additional regression coverage:** `tests/requester-remote/worker-executor-toolkit-hire.test.ts:470`: change the configured mode before reconstruction, and add a resumed requester-executor hire originally selected through a worker-executor configuration. Current coverage does not exercise those complete scenarios together.

Reviewed all supplied tracked changes and both untracked tests. `npm run types` and `git diff --check` passed. Vitest could not start because the read-only sandbox denied its `.vite-temp` write; runtime results were therefore not independently verified. Real process-kill recovery and real TLS/proof execution were not verified.
