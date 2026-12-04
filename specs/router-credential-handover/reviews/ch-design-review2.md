REVISE

References: **D** = `docs/credential-handover-design.md`; **R** = `docs/credential-handover-requirements.md`. Statuses concern the design, not implemented fixes.

1. **Partly fixed.** D:36,119–123 adds local cross-entry rejection, addressing `x402.ts:329–352`. Address separation across configuration changes remains incomplete; see A.
2. **Fixed.** D:101–103 persists `source_pending` before verify, matching `orchestrator.ts:1192–1197` and restart handling in `store.ts:725–749`. This closes the repeated-verify window.
3. **Partly fixed.** D:54,66–70 serializes creation and permanently reserves promoted values. Expired-value reuse is not established for zUSDC; see B.
4. **Partly fixed.** D:34–35,100 defines independent budget accounting and atomic promotion, consistent with `dynamic.ts:769–795` and `budget.ts:84–89`. The claimed buyer-balance protection uses a nonexistent API; see C.
5. **Partly fixed.** D:81–84 supplies standalone gate/transport composition. Purchase admission and lease release remain incomplete; see D.
6. **Fixed.** D:112–114,138–141 explicitly addresses dispatch and operator-address adaptation identified in `main.ts:629–632`, `private-x402.ts:66–68`, and `x402-dynamic.ts:237–238,298`.
7. **Partly fixed.** D:159–160 correctly handles append-before-fsync failure (`journal.ts:290–297`). Recovery still incorrectly depends on the literal last event; see E.
8. **Partly fixed.** D:144 reacquires capacity before forwarding. D:156 ambiguously excludes retained files from accounting; see F.
9. **Fixed.** D:39,74–76,128,132 defines and fingerprints an absolute issuance deadline and checks it immediately before signing.
10. **Fixed.** D:109 corrects the `validAfter` fact; D:228,230,232 adds both retrieval endpoints, both payment headers, and bearer canaries.

New/residual findings:

**A — must-fix: Current configuration separation does not protect historical authorizations.** D:36,123 checks only currently configured recipients. Remove/change a handover recipient, then assign its old address to a static x402 route: an unexpired old handover authorization can be rewrapped for that route and pass the proposed `to` check. The static adapter has nonce binding disabled (`main.ts:1238–1241`). The old handover fingerprint is never consulted when buying that new static quote. State how separation survives retained authorizations/configuration changes.

**B — must-fix: Reusing an expired value does not necessarily create a new zUSDC recipient.** D:61,112 derives both resource binding and requester identity from the same reused digest. `subetha-exact.ts:379–390` consequently sends the same facilitator identity pair; an existing order is rejected under the standard-entry rule at :410–414. Local ledger expiry does not establish that the facilitator has closed/replaced its order. D:69’s unconditional “new recipient” claim needs a defined generation/closure rule and corresponding evidence.

**C — must-fix: The ordering relies on nonexistent buyer-balance checking and drops durable refusal evidence.** D:98–99,239 assumes an inbound balance API; `InboundRail` (`src/ports/inbound.ts:175–210`) has none. Existing balance checks inspect Router outbound funds (`orchestrator.ts:1174–1188`; `main.ts:1357–1368`). Thus unfunded genuine signatures can consume permanent promotion budget, contrary to D:99,231.

Additionally, D:97–99 explicitly writes nothing on reread/balance failure, whereas R:115–116 requires durable “may still settle” evidence. Existing standard purchase binds first (`orchestrator.ts:970–973`) and records reread failures. Define the durable outcome without silently weakening that requirement. Also cover a crash after `created` but before binding: D:189 starts only at `source_credential_bound`, and existing store recovery leaves `created` untouched.

**D — should-fix: Admission does not cover invalid attempts, and successful lease release is unspecified.** D:92–96 rejects invalid credentials before purchase admission, contradicting D:82’s promise to count them. It only explicitly returns both leases when issuance does not occur. Existing purchase leases cover preflight through completion and are always returned (`dynamic-gate.ts:247–258`). Distinguish the purchase lease from retained vault capacity.

**E — must-fix: Completion events break the restart table.** D:136,148 invokes completion after issuance. Existing completion appends `source_completed` or `source_complete_unreported` (`orchestrator.ts:1588–1593`), preserving lifecycle status (`store.ts:493–511`). Neither is covered by D:187–196’s “last row” dispatch; treating it as another terminal can delete a valid issued artifact. Reconcile the replayed lifecycle/artifact state, including these trailing events.

**F — must-fix: Capacity reconstruction must explicitly count surviving artifacts.** D:156 literally permits reading “remaining files and resumable orders are not counted.” Reacquiring only resumable orders does not account for already issued files. Specify that retained artifacts contribute their count/bytes before reopening admission.

**Note — requirements edits and adapter scope.** FR-H1b’s revised lifetime matches D:68–70 conceptually, subject to B and the promotion/binding gap. SR-H2’s exception matches D:119 for EVM; SVM uses a separate adapter (`main.ts:1238–1257`), so no SVM regression is established. I found no supported non-EIP-3009 path through this adapter. R:204’s unconditional unchanged-tests requirement should acknowledge the exception.

Read-only review; no files changed or tests executed.
