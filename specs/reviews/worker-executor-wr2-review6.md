REQUEST_CHANGES

- **MUST — `agents/requester/src/verify.ts:231`, `agents/requester/src/plan-call.ts:492`: a verdict can still precede signing and purchase.** After `call_reserved` is appended, another recorder can successfully write `verdict.json` and `call_verdict`; the planner then signs and buys without checking that decision. The new test explicitly asserts this ordering at `tests/requester-remote/worker-executor-verify.test.ts:982–1001`: `call_reserved → call_verdict → call_signed`, one purchase, and the worker-executor verdict remains permanently unverified. The new rule closes the **before-reservation** window only. Coordinate terminal recording with active planning, or require a safely established terminal state; change this test to reject spending after a decision. This finding concerns the concurrent recorder scenario exercised by the submitted tests; I did not find an ordinary hire caller that deliberately invokes it at that point.

The caller audit supports the narrower compatibility claim:

- `hire.ts:676`: failures with a call number occur after reservation. Earlier refusals take the sequence-refusal branch at `hire.ts:667`, without recording a call verdict.
- `hire.ts:684`: recording follows resumption of an already reserved call.
- `hire.ts:691`: verification follows planning or resumption of a reserved call.
- `hire.ts:373–375`: interrupted-reservation repair appends the reservation before recording.
- Other call-verdict writes and orphan-line repairs are in `verify.ts`. Requester MCP adds no independent call-verdict writer.

Thus I found **no product path requiring an unreserved call verdict**. A direct recorder invocation with a valid call record but no reservation now returns `call_not_reserved` and writes no verdict.

Reviewed all three new test files and the relevant requester/MCP callers and writers. `tsc --noEmit --incremental false` passed. No files changed. Runtime tests, real process-kill recovery, and the claimed unchanged-suite pass were not independently verified in this read-only session.
