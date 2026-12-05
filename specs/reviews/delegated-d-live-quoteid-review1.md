# delegated-d live quote-id fix, Codex review 1 (codex exec --sandbox read-only -m gpt-6-astra, 2026-12-05)

## Prompt

Independent review (read-only) of a minimal fix in the subetha-proof-of-call repository, worktree task/delegated-d (current directory). Answer APPROVE or REVISE with MUST/SHOULD/NIT findings.

Context: the first real nested hire (requester `poc serve` on a Mac, real witness Router) completed: the child worker's paid call was verified and the root's answer signature was valid. But `tree.jsonl` line 3 (`tree_reserved`) failed `parseTreeEvent`, so the task verdict had no tree/child section and `poc audit` reported `tree_journal_line_3` and `answer_validity_differs`. Cause: the real Router's quote id is `0x` + 64 lowercase hex (66 characters), and `parseTreeEvent` checked `quoteId` against `ID = /^[A-Za-z0-9._-]{1,64}$/`. Test doubles used short ids (`q-1`). The writer (`checkTreeReservation` + append) does not validate the field, so the line was written and only the strict reader refused it. The ledger's `call_reserved` does not constrain quoteId shape.

Fix: a `QUOTE_ID` pattern accepting the old `ID` shape or `0x` + 64 hex (either case), used only for `tree_reserved.quoteId`; a test with the real shape and negative cases. With the fix, re-auditing the existing task gives tree ok, the child call verified on all checks, root answer signature valid; the remaining disagreements are only against the task-verdict.json saved by the old code (which is expected; a fresh hire will be run).

Please check: (1) that the pattern is correct and not too loose for a journal that must be strictly parsed (e.g. would mixed case break any equality between journal and ledger reservation identity checks — DB-7 compares quoteId by string equality); (2) whether any other field of any tree event or of hire-seqs/child-result parsing in packages/protocol/src/delegated.ts or agents/requester/src (budget-tree.ts, child-runner.ts, audit.ts, task-verdict.ts) would similarly reject real Router values (paymentId is a UUID, orderId 0{32}+32 hex, intentSha256 64 hex, Router status strings, tx hashes, addresses); (3) whether the writer should validate the event with parseTreeEvent before appending so this cannot recur silently. Keep the answer short.

The diff follows.

## Final answer

**APPROVE**

- **MUST:** None. The pattern preserves legacy IDs and adds exactly lowercase `0x` plus 64 case-insensitive hex digits. Parsing preserves the original string; mixed case cannot bypass DB-7 equality checks. Differing case between records correctly remains a mismatch.
- **SHOULD:** Validate with `parseTreeEvent` in `BudgetTree.#append` before projection or disk writes. Projection alone permits unreadable events. Add a regression proving invalid input leaves both journal and state unchanged. This is follow-up hardening, not a blocker for this minimal fix.
- **NIT:** Add uppercase/mixed-case positive tests and a 65-character negative case.

No analogous incompatibility found for the stated Router values: UUID payment IDs fit both parsers; lowercase order IDs and SHA-256 digests fit; child outcomes are locally generated enums; Router status and transaction references do not pass through `ID`. Worker addresses are checksummed by ENS resolution.

Reviewed both changed files, the five requested requester modules, and supporting reconciliation/identity code. No files changed. **22 tests passed** using Vitest’s native config loader. The live re-audit was not independently rerun.
