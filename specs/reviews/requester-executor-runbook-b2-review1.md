REQUEST_CHANGES

No MUST findings. The following factual corrections are SHOULDs:

1. **All-lowercase EIP-55 addresses are not universally rejected.**  
   `live/DEPLOY.md:681–683`; `live/deploy/proof-of-call-live.witness.env.example:58–60`.  
   `packages/protocol/src/witness.ts:310` accepts an address when it equals its canonical checksum representation, including representations that happen to be entirely lowercase.  
   **Corrected wording:** “Addresses must match their canonical EIP-55 spelling. Lowercase spellings are rejected when the canonical spelling requires uppercase letters.”

2. **The 30-second request timeout is explicitly configured, not Node’s default, and does not govern the upgraded stream.**  
   `live/DEPLOY.md:655`.  
   `witness/src/http.ts:158–161` explicitly sets `requestTimeout = 30_000` and documents the upgraded socket’s independence from HTTP request/header timeouts.  
   **Corrected wording:** “A session lasting longer than 30 seconds through the host’s Caddy remains unverified. The gateway configures a 30-second HTTP request timeout; after upgrade, the relay enforces its own idle and lifetime limits.”

3. **The monitoring description overstates counter coverage and byte availability.**  
   `live/DEPLOY.md:907–911` (also the counter description at `:735–736`).  
   Recovery writes `interrupted` records and logs them without incrementing `ended` (`witness/src/gateway.ts:1093`). Front-level refusals bypass `refused`; that counter increments in `#refuseSession`, not for every wire rejection. Bytes are recorded only after attachment and a non-interrupted terminal outcome (`:1483–1502`), not for every session.  
   **Corrected wording:** “The drain read reports gateway admission-refusal counters and session ends recorded through the running gateway. Front-level rejections and restart-recovered interruptions are excluded. Check recovery logs (`sessionsInterrupted` and `session_end`) for interruptions. Completed attached sessions have byte counts in their owner-readable records; active, pre-attachment and interrupted records do not. No byte aggregate is exposed.”

4. **The status listener cannot categorically detect a proxy.**  
   `live/DEPLOY.md:669–670`.  
   `witness/src/main.ts:113–139` checks the peer, accepted Host values and six specific forwarding headers. A local proxy supplying an accepted Host and omitting those headers can receive the response.  
   **Corrected wording:** “Requests with an unaccepted Host or any of the checked forwarding headers receive 404. Keep this listener unproxied; these checks do not prevent every possible proxy configuration.”

The remaining requested operational checks agree with the implementation: status path/fields/binding and startup rollback; pause contents and absolute path; admission accounting; configuration-error exit status 2 affecting the demo; catalogue/list set equality and coordinated rollout/rollback edits; byte cap; and disclosure keys. An inaccessible path returning `EACCES` pauses even without a file; `ENOENT` means no pause. Ordinary shutdown waits for scheduler executions, not sessions.

The 90-day statement is correctly attributed to the design. The code goes further: `SessionStore` never deletes published session records; it only removes temporary files. There is no timed session-record eviction. The description publishes `recordDays: 90` by default.

Reviewed both changed files and the referenced implementation/design/reviews. No files changed; `git diff --check` passed.

Could not verify runtime tests, historical macOS test results, Linux permissions or deployed configuration, Caddy behavior, host drain execution, or paid acceptance runs.
