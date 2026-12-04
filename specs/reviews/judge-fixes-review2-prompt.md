# Re-review: /hire fixes after a blind judge test (second round)

Same task and scope as the first review (the full diff against the branch head is appended). The first review
(`.claude_workflow/local/judge-fixes-review.md`) returned REVISE with:

1. MUST: refusals by the service's shared admission gate (`gate.admitTask`) omitted `watch`. Fixed in
   `HireDesk.start`: the gate's refusal now carries the latest hire as `watch` and in `detail`. Test: "a refusal by the
   service's shared limits (admission gate) points to a live hire too".
2. MUST: `String.prototype.replace` with a string replacement let `$` sequences alter the no-JavaScript page. All three
   noscript insertions in `live/src/server.ts` (hire page, recent hires, run page) now use a replacement callback. Test:
   "dollar sequences in records and signed texts reach the no-JavaScript page unchanged" (endpoint path `/d$$x/mcp`,
   agent-context with `$& $\` $' $$`).
3. SHOULD: expired early labels could fill the 25 slots. The directory now checks owners newest registration first (at
   most 100 owner checks per read, five at a time) until 25 registered labels are found, then resolves those; docs say
   "at most 25, newest registrations first". Test: 40 expired labels then a newer sponsored agent.
4. SHOULD: the answer text was rebuilt with a fallback to a stored digest. `signedTextsOf` now rebuilds only from the
   stored texts, exactly as the requester does, and offers no text (with a detail) if a text is missing or its digest
   differs. Test: "the answer text is offered only when it can be rebuilt from the stored transcript texts".

Check that these fixes are correct and complete, and look for anything new they introduced. Answer with
`VERDICT: APPROVE` or `VERDICT: REVISE`, then findings labelled MUST / SHOULD / NIT with file, line and fix.

---- DIFF ----
