REQUEST_CHANGES

- **MUST — `agents/requester/src/verify.ts:232`, `agents/requester/src/plan-call.ts:452`: an unreserved local-form verdict can become a conflicting worker-executor verdict.** Process A pauses after publishing `call.json`, before appending `call_reserved`. Process B calls `recordUnverified`, strips `planned`, and writes the local-form verdict. A then continues: its `plan.lock` does not conflict with B’s `verify.lock`, and it never checks that verdict before reserving, signing and purchasing. Subsequent verification rejects the genuine verdict as `verdict_record_missing_or_modified` because it lacks attribution and worker-executor non-claims; audit reports attribution disagreements. Synchronous code without an `await` does not exclude another process.

  Prevent terminal recording from racing reservation, or refuse to record an unreserved call. Add a regression where the paused planner **continues after** `recordUnverified`; the new crash test stops before this conflict occurs.

Nothing was signed or purchased at the initial unreserved point: `call.json` precedes reservation, which precedes `signInbound` and `privatePurchase` (`plan-call.ts:437,452,466,478`). Local-form wording is therefore defensible for a permanently abandoned attempt, but the implementation does not enforce permanent abandonment. `resumeCall` itself cannot append the missing reservation—it returns `call_not_reserved`, or `decided` after the verdict exists.

The reload under `verify.lock` looks correct. For requester-executor, local and witness calls, I found no additional policy change attributable to that reload: it revalidates the files and uses current call/owner data. The pre-lock missing-record/deadline checks still return early.

Reviewed the tracked diff and all three new `worker-executor-{plan,verify,audit}.test.ts` files. No files changed. `npm run types` passed. Test execution was blocked at Vitest startup by the read-only sandbox (`EPERM` writing `.vite-temp`), so I could not independently verify test results or dynamically reproduce the race.
