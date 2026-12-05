<!-- Lane W (variant D), review round 1. Codex CLI `codex exec --sandbox read-only -m gpt-6-astra` (model confirmed in the CLI header), 2026-12-05. Verbatim output. All findings applied before round 2. -->

**REVISE**

- **MUST — `agents/worker/src/brains.ts:165`: Invalid child attribution becomes an own-call claim.**  
  `parseDelegatedAction` drops a non-string `childTaskId` instead of dropping the claim. Reproduced with `childTaskId: 5`: after parsing and `cleanDelegatedResult`, the claim survives without child attribution, so R evaluates it against the parent’s call 1. This bypasses the cleaner’s explicit rejection of invalid child references. **Fix:** reject claims containing a non-string child ID; preserve string IDs exactly for subsequent validation. Add an end-to-end parser → cleaner regression test covering numeric, null, unknown and valid IDs.

- **SHOULD — `agents/worker/src/brains.ts:174–177`: Child prose can escape its displayed data boundary.**  
  Child answers, claim text and quotes are interpolated verbatim into `<subworker>`. A valid payload containing `</subworker>` followed by fabricated instructions or history appears outside that boundary. The system warning helps, and spending remains requester-controlled, but this unnecessarily weakens prompt isolation. **Fix:** encode child prose in an escaped structured representation, keeping service-generated identity/status metadata separate. Test delimiter and fabricated-history payloads. Escaping is mitigation, not a complete prompt-injection defense.

- **SHOULD — `tests/worker-service/delegated-service.test.ts:389–420`: Deadline tests depend on scheduling margins and omit restart-bound expiry.**  
  Real-time sleeps and a 200 ms pending-hire window can fail under slow CI. The restart test supplies immediately, so it does not prove that recovery preserves the original remaining wait instead of granting another full wait. **Fix:** use fake timers with controlled time; assert survival past the original wall deadline, eventual closure at the extended bound, and restart shortly before/after the persisted hire deadline.

- **NIT — `agents/worker-service/src/delegated.ts:184`: Supplied-row conversion duplicates the frozen helper.**  
  The implementation currently matches `delegatedSuppliedEntryOf`, including refusal rows and child digests. **Fix:** reuse that helper through a small adapter, or add equivalence tests for every outcome to prevent future signing/verifying drift.

The reviewed binding checks collectively reject wrong task, seq, action digest, root and worker name. Default acceptance/final-signature construction and model prompt/parser paths remain intact for ordinary inputs. Hire sizing is conservative against the supplied call summaries; hire count bounds deadline extensions. No spending capability was introduced.

Reviewed all ten requested changed files, the full specification and frozen protocol. No files changed. `npm run types` passed; the malformed-attribution reproduction succeeded. The worker-service/protocol test command could not start because the read-only sandbox blocked Vite’s temporary file. R’s actual row reconstruction is not present in this branch, so cross-lane integration remains unverified.
