REVISE

1. **must — Uncertain payment still becomes “no call paid” in the comparison.**  
   `live/public/hire.js:277–278` treats zero Router-confirmed payments—and a missing summary—as proof that nothing was paid. The newly tested `unknown` outcome therefore displays an uncertain payment in the timeline but “no call paid” in the answer comparison. This leaves round-1 finding 4 partially unresolved and contradicts requirements §5.

   **Fix:** say “0 Router-confirmed paid calls,” preserving the distinction between no confirmation and confirmed nonpayment. Do not default a missing summary to a definitive payment claim. Add a renderer assertion for the production-shaped `unknown` case.

2. **must — Recovered, finished hires can show permanently pending evidence.**  
   `live/src/hire.ts:895–910` uses `pending` and `pending_verdict` when `active` is false. Recovery publishes these projections as `state: "done"` without resuming the hire or generating the missing verdict. A crash after reservation but before signing leaves payment “pending”; a crash after purchase but before verification leaves verification “pending.” The browser stops polling finished hires, so these states never resolve. Requirements §§5–6 require distinguishing unsigned commitments and recording interrupted paid calls as not verified.

   **Fix:** distinguish a terminal part from one awaiting execution. For terminal interrupted parts, show reserved-but-unsigned calls as `not_signed`, preserve uncertain signed payments, and show absent verification as “not verified: interrupted / verdict unavailable.” Add recovery fixtures containing a hire sequence plus reservation-only and purchased-without-verdict records; assert the final JSON and rendered states.

The other round-1 fixes are present: shared conservative payment classification feeds accounting; the local contrast includes its answer and empty calls; commitments and confirmed payments are separated; the hire’s snapshot is rendered; catalogue refreshes share an in-flight fetch; admission is rechecked after awaiting; active views are cached. The requested regression tests were added, though they do not catch the two display cases above.

Rechecked sponsored-fund admission, XSS handling, ENS SSRF protections, rate/resource controls, and wiring. No additional actionable issue found in those paths. Production retains the pinned worker transport; display text uses text nodes or HTML escaping, with restricted explorer links.

Reviewed the supplied changed files, referenced specs, and dependent requester/gate interfaces. No files changed. `npm run types`, JavaScript syntax checking, and staged diff whitespace checking passed. Integration tests were not executed because their fixtures require filesystem writes in this read-only environment.
