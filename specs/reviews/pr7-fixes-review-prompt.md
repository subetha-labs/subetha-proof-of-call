You are an independent reviewer. Review the diff below (appended after this prompt) for correctness, safety and test
adequacy. The repository working tree is available read-only at the current directory; open any file you need.

Context: PR subetha-labs/subetha-proof-of-call#7 (branch task/witness-integration) had a final review
(.claude_workflow/local/pr7-final-review.md is NOT available here; its relevant findings are summarized below). This
diff fixes the findings that are safe before the 2026-12-06 hackathon freeze. Other uncommitted changes in the working
tree (live/src/hire.ts, live/public/*, live/src/server.ts, README.md, docs/, evidence/README.md, tests/hire-page/*) belong
to another author and are NOT part of this review.

Findings being fixed:
1. MUST. The public worker MCP endpoint (agents/worker-service) accepts `accept_task` with no credential and starts a
   paid model brain; only a concurrent bound of 4 open tasks existed. Fix: global accepts-per-hour/per-day caps in
   `acceptOne` (env WORKER_MAX_ACCEPTS_PER_HOUR / WORKER_MAX_ACCEPTS_PER_DAY), counted from the persisted store so a
   restart does not reset them; shorter deployed supply timeout / task wall (env example).
2. SHOULD. `audit_task` compared only `summary.quotes` of the saved task verdict; now compares claims and summary in
   full and reports a missing task-verdict.json.
3. SHOULD. ENS snapshot claimed Sepolia without checking the RPC chain; now `eth_chainId` must be 11155111, else
   `ens_wrong_chain`.
4. Docs only: requester MCP restart forgets hires; corrected the `unfinishedHire` comment and documented the limit.
5. SHOULD. Worker store writer: short writes ignored, dir fsync errors swallowed, temp opened "w"; now the shared
   `writeAll`/`fsHooks` pattern.
7. NIT. MCP get_result `paidCalls` counted reservations; renamed to `reservedCalls` (list and spent field).
8. NIT. An ended hire without a result was re-run on the next invocation. Deliberately narrowed: every end is final
   except `worker_gone` without a worker result, because the design's resume table and existing tests resume a hire
   after W disappeared (persisted supply re-sent byte for byte). Judge whether that narrowing is sound.
9. NIT. Slot token comparison now constant time.

Questions to answer:
- Any correctness bug, regression or unsafe behaviour introduced? (e.g. the accept cap counting, the store now throwing
  where it used to swallow errors — what happens to a throw inside a timer callback in service.ts, is that acceptable?)
- Does the audit comparison produce false disagreements on a consistent home (local tasks and ENS hires)?
- Are the tests adequate for each fix?

Answer in this format: a verdict line (APPROVE / REVISE), then findings each labelled MUST / SHOULD / NIT with file:line
and a concrete fix. Be concise. Write in English.

----- DIFF -----
