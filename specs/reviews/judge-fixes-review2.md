VERDICT: REVISE

- **SHOULD — `live/src/hire-directory.ts:246`: Expired labels can still permanently hide active agents.** Every refresh checks the same newest 100 candidates. An active agent followed by 100 expired registrations remains invisible across refreshes, even with an empty directory. Reproduced in memory. **Fix:** retain a rotating ownership-check cursor and active candidates across refreshes; test discovery beyond 100 expired labels.

- **SHOULD — `live/src/hire-directory.ts:291`: Candidate storage contradicts “newest registrations first.”** Re-registering an existing label leaves its original position unchanged. After 1,000 distinct labels, all new labels are silently discarded permanently. Both cases were reproduced in memory. **Fix:** update recency on every registration and evict oldest candidates when enforcing the storage cap. Add re-registration and capacity tests.

The admission-gate watch link, all three replacement callbacks, and transcript-text reconstruction fixes correctly address the other prior findings.

Reviewed the supplied diff and surrounding requester/protocol logic. TypeScript checking passed; in-memory directory reproductions confirmed the findings. Integration tests were not run because they write files and this session is read-only. No files modified.
