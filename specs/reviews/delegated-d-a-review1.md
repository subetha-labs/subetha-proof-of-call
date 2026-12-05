**REVISE**

**MUST — blocks freeze**

- `packages/protocol/src/delegated.ts:701,743` — `ChildResult` requires a resolved worker address/block even when ENS resolution fails **after `child_bound`**. DH-8 then cannot produce a valid terminal payload without inventing identity data. **Fix:** support an explicitly unresolved worker identity for `no_answer`, with null acceptance, no signature/calls, and a fixed failure reason; add a resolution-failure vector.

- `packages/protocol/src/delegated.ts:575–581,654` — Hire replay is inconsistent: projection permits `child_refused → child_bound` for the same digest, silently ignores conflicting refusal events, and loses the original refusal reason. `checkHire` returns `hire_seq_conflict` even for an identical refused retry. **Fix:** make refusal terminal, retain its reason for identical replay, distinguish conflicting attempts from the original decision, and reject impossible transitions. Test crashes between refusal persistence and supply.

- `specs/delegated-d.md:90,122` — Recovery between `tree_reserved` and per-home `call_reserved` is unspecified. Today’s runner resumes from the per-home reservation; if absent, it can generate a fresh order and reserve the same logical call again. Order-ID uniqueness alone cannot prevent that. **Fix:** specify reconciliation by `(leafTaskId, seq, callNumber)` before planning, including a terminal interrupted outcome for a tree-only reservation, and test that exact crash boundary.

**SHOULD**

- `packages/protocol/src/delegated.ts:354–369` — `parseChildMandate` accepts changed instruction/API/budget/name while retaining the original `actionSha256` and child ID. **Fix:** reconstruct the hire action from mandate fields and require its digest to match; enforce `rootTaskId === parentTaskId` for the frozen one-level model.

- `packages/protocol/src/delegated.ts:556–593` — Replay does not implement DB-1’s full consistency promise: unknown/conflicting `child_ended` events are ignored, child IDs are not checked against their derivation, and impossible budget/API histories are accepted. **Fix:** validate these invariants during projection and add negative replay tests.

- `specs/delegated-d.md:155–161` — R1/R2 lack a frozen shared persistence contract for delegated hires. Existing `HireRecord`/`SeqRecord` require call-only fields and supply payloads; `witness.ts` has no assigned lane owner here. **Fix:** define a delegated record extension and ownership now, including action, mandate, terminal payload, and artifact locations consumed by audit.

**NIT**

- `packages/protocol/src/delegated.ts:8–13` — References to “D-4.2” through “D-4.8” do not match the spec headings. **Fix:** reference actual sections or requirement IDs.

Reviewed all four requested files and relevant requester/worker context. All **18 protocol tests pass**; TypeScript checking passes. No files changed.

For valid state, ancestor charging and bounded BigInt arithmetic look sound under the stated serialization. Child-ID/order derivation and W1’s payload-digest commitment are coherent; the default path and attribution-versus-verification disclosures remain preserved.
