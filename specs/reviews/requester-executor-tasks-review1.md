**REQUEST_CHANGES — execution should not start yet.**

- **MUST — C1 cannot pass its independent acceptance gate.** [Ownership and sequencing](specs/requester-executor-tasks.md:89) place transport-union widening in C1, but its consumers in C2. An in-memory TypeScript check of that widening produces errors at `plan-call.ts:404,411` and `verify.ts:309`. Move the necessary type plumbing into C1 or a prerequisite task. Also explicitly permit updating `readExecution`, which currently rejects the new transport.

- **MUST — zUSDC verdict/check plumbing lacks ownership.** [CZ1–CZ3’s file lists](specs/requester-executor-tasks.md:92) cannot deliver all their promises. `verdict.ts` currently calls `callNonClaims` with only the transport; adding A2’s optional inbound argument does not propagate asset/check information. CZ3 promises ledger and verdict check results but owns neither file, and excludes toolkit `mcp.ts`, where configured dependencies are assembled and runtime provider-substitution checks belong. Assign the complete configuration → call → ledger → verification/verdict/report path, with prerequisite interfaces and ordered ownership. Otherwise implementers must guess or exceed scope.

- **MUST — CZ1’s acceptance includes downstream CZ2 behavior.** [CZ1 claims ZT-4](specs/requester-executor-tasks.md:431), which includes `create_mandate` refusing an incompatible API; that implementation belongs to CZ2’s `core.ts` changes. Split ZT-4 explicitly between the tasks, or move that implementation earlier. CZ1 cannot require the complete test while preceding its implementation.

- **MUST — rollout ownership is not disjoint.** [W6 ownership](specs/requester-executor-tasks.md:100) gives F2 and ZF the same README/stage files, but both can start after F1 and neither depends on the other. Separate worktrees do not prevent conflicting edits or stale stage claims. Serialize those updates or give one coordinator task ownership; replace overlapping evidence globs with task-specific names.

- **SHOULD — reconcile the dependency table with the briefs.** CZ3’s table row omits CZ2 despite the wave, ownership table and brief requiring it. Explicitly name F2’s OA-1 gate alongside OA-6. Clarify that the Router’s single-branch workflow overrides the general one-branch-per-task rule.

The remaining structure is sound: every RT/ZT ID is assigned; ZR0’s negative outcome explicitly substitutes unchanged D-6 disclosures and drops the conditional tests. B1/C1 have named wire interfaces from A1. W1–W4 ownership otherwise appears disjoint; npm commands match both repositories. Review-before-merge, G, B3 and owner gates are stated. A1’s two draft disagreements and adopted stricter rules are precise.

Reviewed the three specs, draft changes, relevant source/test trees, scripts and Router instructions. No files changed. Full tests were not run; the targeted in-memory typecheck confirmed the blocker above.
