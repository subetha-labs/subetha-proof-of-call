# Independent re-review (round 2) of lane U, task T8: the walletless `/hire` page (branch `task/witness-hire-page`, base `origin/task/witness-integration`)

You are in the repository root of `subetha-proof-of-call` (read-only). Round 1 (`.claude_workflow/local/witness-hire-page-review.md`
in this worktree, also quoted below) said REVISE with these findings, all applied in the diff that follows this prompt:

1. must — a production `unknown` purchase answer was classified as known and reset the pause streak. Now one mapping
   `signedPaymentOf()` (paid: `awaiting_session`, `finalize_failed`, `paid_data_unavailable`; refused_by_router:
   `rejected`, `payment_required`, `not_approved`, `approval_mismatch`, `resource_mismatch`; everything else, including
   no answer, `unknown`, `response_lost`, `uncertain` and unrecognized outcomes: uncertain) is used for both the display
   (`paid.state`) and the accounting (`paymentOf` → the pause).
2. must — the local no-call contrast never rendered its answer: it now has `answer.present: true` and `calls: []`; the
   no-JavaScript view prints the contrast's answer.
3. must — payment outcomes were mislabelled: see 1 (`paid_data_unavailable` is paid, `unknown` is uncertain).
4. must — commitments were presented as spending: `spending.consumedAtomic` became `committedAtomic` with a note that
   it is a commitment against the cap, not a statement of on-chain payment; `summary` now has `reservedCalls` (the task
   verdict's call records), `paidCalls` (Router-confirmed: handover or a paid outcome) and `verifiedCalls`; the page
   labels follow ("N PAID (ROUTER CONFIRMED) · M RESERVED", "Requester's ledger: … over M reserved call(s)", and the
   contrast subtitle derived from the Router-confirmed count).
5. should — the hire's own snapshot is now rendered in the run section ("ENS records this hire used").
6. should — catalogue refreshes share one in-flight fetch; `start()` checks busy and the hire rate limit before the
   catalogue read and again after it (no await between the re-check and the reservation); a running hire's view is
   rebuilt at most once a second.
7. should — new tests: production-shaped `unknown` outcome (uncertain, counted, pause streak +1, the mapping table),
   two concurrent starts behind a deferred catalogue (exactly one admitted), a pause between quote and signature
   (nothing signed or bought, reserved call counted), recovery after publication before settlement (settled once;
   a second recovery changes nothing), and the contrast answer.

Check that each finding is resolved without a regression, then look once more at the same six areas as round 1:
abuse of sponsored funds; honesty of every displayed claim against requirements sections 5-6 and design 7.1/7.2;
XSS from ENS text records and the worker's text; SSRF via names; rate limits and resource use; wiring and tests.
Specs: `specs/witness-requirements.md` (H-1..H-4, N-4, N-5, sections 5, 6), `specs/witness-design.md` (4.5, 8, 10).

Write the verdict first: APPROVE or REVISE. Then numbered findings (must / should / nit) with file, line and a concrete
fix. Under 1000 words.
