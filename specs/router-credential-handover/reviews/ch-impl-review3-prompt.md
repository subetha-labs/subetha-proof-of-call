# Independent implementation review 3 (narrow): fixes for review 2

You are in the SubEtha Router repository root with read-only access. Review 2 (`.claude_workflow/local/ch-impl-review2.md`) returned REVISE. Two findings were applied in the diff below; review only whether these fixes are correct and complete, and whether they introduce a regression.

1. Recipient-history check when `router.handover` is absent: `assertNoPastHandoverRecipient` in `src/main.ts`, called from `onStoreLoaded`; `handoverRecipients` added to the `onStoreLoaded` view in `src/core/orchestrator.ts`. Check: does it run before any request is accepted; does a throw stop startup cleanly; does it cover static routes and dynamic (including private) profiles; is the handover-enabled path unchanged; any config where a past handover recipient can still become another entry's recipient.
2. Concurrent promotion cap: `promotionsInFlight` in `src/core/handover.ts`. Check: no await between check and increment; no double count once the `created` row is in the store; no leak on any exit path (throws included); resume paths (`promoted !== undefined`) not counted.

The second finding of review 2 (upstream URL in the journal and in the 409 body) was deliberately not changed: the requirements make only the buyer's order value secret, the design persists the URL, and the 409 goes to a caller who sent that URL in the request path. Do not report it again unless you see a leak to a party that did not supply the URL.

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Then findings (`must` / `should` / `nit`) with file, line, concrete scenario and smallest fix. No padding.

---

## Diff

