REQUEST_CHANGES

1. **MUST — `agents/requester/src/transport-worker-executor.ts:324`: a refused call can later send its credential.**  
   The `ctx.finalOrder` digest check returns `refused` outside the ownership lock and leaves no terminal record. Concrete sequence: the saved order is correct, `start` receives mismatching bytes and refuses, then a restarted `collect` reads the correct file and registers/hands over the purchase. A concurrent valid `start` can likewise proceed after the refusal.  
   **Fix:** perform this validation under ownership and durably record the refusal for the matching call before returning. Preserve an existing latch rather than overwriting it. Test refusal followed by `collect`, restart, and concurrent `start`.

2. **MUST — `agents/requester/src/transport-worker-executor.ts:495` and `:627`: hand-over checks precede potentially slow reconstruction.**  
   After checking the margins/reservation, `#handover` reads, canonicalizes, encodes and hashes the order. If the check passes with exactly 29,000 ms remaining—or a reservation almost expired—a filesystem delay can exhaust the margin before the latch is written. The replay path has the same gap.  
   **Fix:** build and validate the hand-over first, then check the clock and reservation immediately before writing the initial latch, or sending the identical replay. Add a clock-advancing reconstruction test.

3. **MUST — `agents/requester/src/transport-worker-executor.ts:656`, `:659`, `:780`: worker-controlled text can persist and expose the credential.**  
   W already knows the credential. It can return a statement containing it after the required header, or a short credential value as `failure.reason`. The committed parser accepts both shapes; `#noteState` writes them into `execution.json`, and `#noBundle` can return the failure reason as error detail. I confirmed parser acceptance using the fixture’s credential marker. The current leak test uses only honest responses.  
   **Fix:** prevent arbitrary worker text from entering durable records or diagnostics: retain safe structured statement evidence and fixed failure classifications, representing rejected evidence with fixed codes. Preserve collection of otherwise valid bundles when statement evidence is invalid. Add hostile credential-echo tests.

4. **SHOULD — `agents/requester/src/transport-worker-executor.ts:430`, `:466`: expired reservations do not prevent signing or registration.**  
   Resume after the reservation expires while the credential still has ample lifetime: R signs and registers, then rejects only at `K_ho`. This falls short of the review’s explicit requirement that registration also require a usable reservation, although the design’s registration threshold row focuses on credential/session lifetime.  
   **Fix:** check reservation expiry before signing and before the first registration send; test expiry during signing.

5. **SHOULD — `agents/requester/src/attribution.ts:78`: malformed statement evidence invalidates unrelated evidence.**  
   `readWorkerExecution` rejects the entire record when just the statement’s signature or shape is malformed. Consequently, an intact grant becomes `grant_missing`, and the intact session evidence can become `claim_grant_digest`. Attribution correctly remains false, but the reported missing pieces are wrong.  
   **Fix:** retain the strict all-or-nothing reader for transport operations; give attribution independent bounded validation of each evidence component. Test that corrupting only the statement leaves `grant` and `sessionRecord` true.

6. **SHOULD — `tests/requester-remote/worker-executor-doubles.ts:191`: the worker double can re-admit a consumed reservation.**  
   After `forget(seq)`, the execution lookup misses, but first admission never checks `reservation.consumed`. Replaying within the reservation lifetime increments admissions again. Retention deadlines also are not enforced by the double.  
   **Fix:** retain consumed-sequence/tombstone semantics and enforce logical retention expiry. Otherwise these doubles cannot substantiate the claimed restart/replay guarantees for WE1.

The requested design decisions otherwise assess as follows:

| Decision | Assessment |
|---|---|
| Durable reservation note, copied into the call; `reservation.seq` | Accept the approach. Bind notes to task/worker identity and prevent conflicting replacement if the home can contain multiple hires. |
| Optional timing/polling constructor members | Accept; validate positive finite intervals to avoid pathological polling. |
| Optional latch fields with `not_sent:<reason>` | Accept; sent latches must remain whole and immutable. |
| Separate execution-record reader/writer | Accept; explicitly permitted by current 4A. Attribution needs the separation described above. |
| Raw registration/view response bodies | Accept; necessary for duplicate-key detection. |
| Terminal known registration refusals, including `rate_limited` and `mode_off` | Accept under the specified conservative policy. Sections 2 and 10 explicitly allow paid, not-verified terminal registration refusals; payment does not require retrying. |
| State-first identical hand-over replay | Accept. Unusable state answers correctly remain unknown; matching states avoid retransmission; `execution_not_found` permits only the latched content while margins hold. |
| PID-only lock, without boot ID | Safe for mutual exclusion under the stated local-process model; weaker availability after reboot/PID reuse. It conservatively blocks rather than stealing a live PID’s lock. No local child-process cleanup is needed here. |
| Collection mapping; unreadable view after latch → uncertainty | Accept. It avoids treating W’s refusal as proof that no claim was consumed. |
| Structural witness-description check | Accept for this task’s documented fields; a strict description reader would improve duplicate-key/version handling. |
| `collect` writes `calls/<n>/bundle.json` | Accept; explicitly required by design 8.1. |
| Payer-signature and acceptance-authenticity checks deferred to WR2 | Accept for 8.3 attribution with trusted caller inputs. WR2’s audit must independently perform both checks before relying on this result. |

The grant reconstruction, persisted-grant reuse, canonical-order transmission, attachment predicate, statement bindings, and `verified` prerequisite otherwise match the specified design. Network response readers enforce the required raw-reader-first ordering. I found no ordinary locked path sending two different hand-over contents; finding 1 concerns sending after refusal.

Reviewed all six WR1 files; no source changes made. Tests contain useful behavioral counters and boundary cases, but edited-record “crashes” do not verify real durability or cross-process interleavings.

**Could not verify:** the focused Vitest suites failed before running because the read-only environment blocked Vite’s configuration-cache write (`EPERM`). Real process-kill recovery, WR2/WR3 integration, and production worker/witness behavior remain unverified.
