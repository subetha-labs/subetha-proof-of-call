# Variant D process-kill restart tests: independent review (round 1)

Reviewer: Codex CLI 0.157.1, model `gpt-6-astra`, `codex exec --sandbox read-only` (reasoning effort medium,
session 01a242bf-69eb-7801-b1cc-ac1a6224a3bf). Input: `delegated-d-killtest-review-prompt.md` followed by the staged
diff against `task/delegated-d` (8b96210). The reviewer could run `npm run types`; vitest could not start in its
read-only sandbox, so it did not reproduce the test results.

## Verdict (verbatim; curly quotes written as ASCII; full transcript in the session scratchpad, not tracked)

APPROVE

**MUST**

None. This closes review3's requested process-kill test at a persisted child boundary. Hook placement follows the synchronous fsynced writes. Exact purchase, reservation, acceptance, and child counts prevent the central assertions from passing vacuously.

**SHOULD**

- `agents/requester/src/plan-call.ts:263` — The paid-but-not-persisted window remains untested: `after_call_signed` has zero purchases; `after_purchase` already has all artifacts. Add a pause after successful purchase returns, before artifact writes. Assert one purchase before and after restart, no new signing/reservation, and terminal `uncertain`.

- `tests/integration/delegated-kill.test.ts:453` — All cases exercise child calls; root-call reconciliation remains outside this subprocess coverage. Add a delegated root-call scenario killed after `tree_reserved` and `call_reserved`, asserting path `[taskId]`, unchanged charges, and zero purchases.

- `tests/integration/delegated-kill.test.ts:356` — Failure cleanup sends SIGKILL without awaiting process exit, and calls `closeAllConnections()` only after awaiting server closure. A stalled active connection can delay cleanup; a surviving process can race directory removal. Await daemon exits, track clients for unconditional closure, and force-close server connections before awaiting close completion.

**NIT**

- `packages/runtime/src/test-pause.ts:13` — "Never … by accident in production" overstates the guard: inherited environment variables can enable it. State the precise three-variable condition. Disabled hooks still incur function calls and an environment read; they have no filesystem or waiting cost when `NODE_ENV !== "test"`.

- `specs/delegated-d.md:91` — "Journal and ledgers line for line" overstates `booksAgree`, which compares reservation identity fields bidirectionally. Say "reservation identities agree between journal and node ledgers." Clarify that these seven subprocess cases supplement exception-based coverage; they do not cover every acceptance-test-4 boundary, notably refusal and post-supply.

## Disposition (all applied)

- SHOULD paid-but-not-persisted: new point `after_purchase_returned` (plan-call, after `privatePurchase` returned
  `awaiting_session`, before any hand-over file). Test asserts at the kill: last child ledger line `call_signed`, one
  purchase, no `payment_header.json`; after the restart: still one purchase and one signature, one `tree_reserved`, the
  call ends `uncertain` / `interrupted:awaiting_session`, hire `done`, audit clean.
- SHOULD root calls: new describe "killed during a delegated ROOT call" (W2 not hosted, so the child ends
  `child_unresolved` and the sub-hire W1 calls the API itself), killed after `tree_reserved`, `call_reserved` and
  `call_signed` of W1's own call: journal `[tree_root, child_bound, child_ended, tree_reserved]` with path `[taskId]`,
  zero purchases, zero or one signature, the root ledger's end (`reservation_interrupted` / `interrupted` /
  `uncertain`), no second resolution, audit clean.
- SHOULD cleanup: `afterEach` closes every tracked daemon client, awaits the exit of every daemon it SIGKILLs, and
  force-closes both servers' connections before awaiting their close.
- NIT hook wording: the module doc states the exact three-variable condition (an inherited environment included) and
  the cost when not selected.
- NIT spec wording: "reservation identities agree between the journal and the node ledgers (both ways)"; the
  process-kill cases are stated to supplement, not replace, `delegated-recovery.test.ts` (refusal-before-supply and
  post-supply stay covered there).

After the fixes: `npm run types` clean; `tests/integration/delegated-kill.test.ts` 12 passed; full `npm test`
1127 passed, 1 skipped. No second review round was run (one round was the agreed budget).
