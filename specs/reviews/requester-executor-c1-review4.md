APPROVE

1. **Round-3 MUST resolved.** `collect` now rechecks quarantine inside the acquired `prove.lock`’s `try/finally`, before `#prove`. A waiting collector cannot bypass quarantine when the previous owner marks the home and releases its lock. The added cross-process regression targets that sequence.

2. **The session check is consistent with E-5.** Blocking an already-paid but unstarted session is a reasonable application of “starts no further paid call in that data directory.” Preserving that call’s session state and attach counter permits recovery under 5.5 without repurchase or an unsafe replay. Cleanup of its confirmed-gone runs still occurs through `#drive`, consistent with E-6.

   Missing the deadline while blocked is an acceptable containment consequence, not a reason to bypass quarantine. However, the specification does **not explicitly disclose this cross-call, pre-attach case**; D-1 emphasizes failures after attach. It should state:
   - Quarantine also blocks sessions for purchases already paid for, and further proof attempts.
   - Deadlines continue running; affected calls can remain paid, unverified and unrefunded even without an attach.
   - Unaffected calls retain their recovery state; lifting quarantine permits only the retries and deadlines already allowed by 5.5.

   Also clarify the recovery procedure: **removing the marker alone is insufficient** when a durable `failed:cleanup_unconfirmed` record remains—`#quarantined()` recreates it.

3. **No new blocking defect found in these two changes.** The new checks do not consume attempts or overwrite the blocked call’s session state. Published-bundle retrieval remains available.

Reviewed the transport, added quarantine regressions, requirements/design sections, and relevant verification flow. `npm run types` and `git diff --check` passed. No files changed.

I could not verify runtime regressions or platform process containment in this read-only environment. The waiter test uses a timed delay rather than an explicit acknowledgement that B reached the prove-lock wait, so its scheduling determinism remains unverified.
