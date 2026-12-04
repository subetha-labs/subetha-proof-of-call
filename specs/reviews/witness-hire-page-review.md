REVISE

1. **Sponsored funds — finding (must): real payment ambiguity bypasses the pause.**  
   [live/src/hire.ts:745](live/src/hire.ts:745) recognizes `response_lost` and `uncertain`, but the production Router client returns **`unknown`** for transport failures, unreadable responses and some server failures. `paymentOf()` therefore classifies these as `known`; settlement resets the ambiguity streak instead of advancing it. This also affects recovery.

   **Fix:** explicitly classify `unknown` as ambiguous, and default unrecognized signed-purchase outcomes to ambiguous unless definitively known. Add production-shaped `unknown` cases for normal closure and recovery, asserting the pause threshold. Keep the reserved call amount counted.

   Otherwise, the allowlist, catalogue selection, mandate caps and durable admission are correctly wired. No simultaneous-start race found: after the catalogue await, the busy check through assignment of `#running` contains no asynchronous yield. Recovery does not repurchase.

2. **Displayed claims — findings (must / should).**
   
   **Must: the default no-call contrast never renders its answer.**  
   [live/src/hire.ts:1010](live/src/hire.ts:1010) omits `answer.present`. `answerCard()` at `live/public/hire.js:204` consequently prints “No answer was handed in” and returns before displaying the copied answer, unmatched quotes or zero-call evidence. This breaks H-2 in the default configuration.

   **Fix:** emit `present: true` for an available local contrast and test the actual renderer, including answer text and unmatched-quote badges.

   **Must: payment outcomes are mislabelled.**  
   [live/src/hire.ts:854](live/src/hire.ts:854) maps both production outcomes `unknown` and `paid_data_unavailable` to `refused_by_router`. Neither establishes refusal; the latter explicitly reports a paid outcome.

   **Fix:** use an explicit outcome mapping shared with accounting: uncertainty stays uncertain; paid-but-unavailable stays paid, with unavailable execution/evidence stated separately.

   **Must: commitments are presented as actual spending.**  
   [live/public/hire.js:229](live/public/hire.js:229) labels `summarize(ledger).consumed` as “Spent.” That sum includes reservations whose signature was refused or whose payment is unknown. The summary also labels the task verdict’s call count as “PAID CALLS,” although it counts call records. Requirements §5 explicitly distinguishes these cases.

   **Fix:** label these “budget committed/counts against cap” and “reserved calls,” or calculate a separate Router-confirmed paid count. Derive the unconditional “made paid calls” subtitle at line 266 from actual outcomes too.

   **Should:** `renderPart()` at `live/public/hire.js:174` does not display the fresh hire’s endpoint/context/full snapshot. A prior resolve panel can show an older snapshot; a direct `/hire/{id}` visit has no populated resolve panel. Render `view.hire.worker` using `recordsInto()` so the visible records belong to the actual hire.

   The principal plaintext, Verifier, common-operator, signature-scope, correctness and no-refund disclosures are present.

3. **XSS / injection — ok.**  
   [live/public/hire.js:7](live/public/hire.js:7), `live/src/hire.ts:218`, and `live/src/hire.ts:880`: untrusted display text uses text nodes, control/bidi stripping and bounded projections. Server rendering escapes values; explorer links have anchored allowlists. ENS endpoint text does not become a browser link. Routes constrain IDs before filesystem access. JSON and HTML pass through the output guard with appropriate content types, CSP and `nosniff`.

4. **SSRF via names — ok.**  
   [live/src/hire.ts:430](live/src/hire.ts:430) normalizes names and checks sponsorship before starting a hire. Production wiring passes no test connection override; `ensHireSeam` resolves afresh and uses the pinned, address-checked worker transport. Resolve-only requests use the ENS resolution port without contacting the worker. Witness origin, Router URL and catalogue source come from configuration, not request fields.

5. **Rate limits / resources — finding (should): catalogue caching permits refresh stampedes.**  
   [live/src/hire.ts:969](live/src/hire.ts:969) caches completed catalogue results but not an in-flight fetch. At cold start or expiry, concurrent anonymous info requests each initiate a witness fetch. Hire POSTs also fetch before checking busy/rate limits.

   **Fix:** share one pending refresh promise and clear it in `finally`. Consider a short cache for active hire views: every poll currently synchronously rereads the hire, ledgers, verdicts and contrast, while the existing per-address limit bounds concurrency rather than request frequency.

   Hire/lookup rate limits, lookup concurrency, body limits, one-at-a-time execution and retention of settled directories otherwise look appropriately bounded.

6. **Integration / tests — finding (should): important failure contracts are untested.**  
   [tests/hire-page/hire.test.ts:247](tests/hire-page/hire.test.ts:247) exercises useful end-to-end doubles, but its happy-path JSON assertions miss the broken contrast renderer and production `unknown` outcome. The busy test sends requests sequentially; recovery covers only a signed call without a purchase response.

   **Fix:** add focused regressions for the findings above, simultaneous starts behind a deferred catalogue response, pause/stop between quote and signing, and recovery after publication but before settlement. Assert no repurchase and no second budget charge on repeated recovery.

   Main wiring, secret registration, recovery ordering, disabled routes, JSON-only POSTs, cross-site refusal, guides and preservation of existing route meanings otherwise look correct.

Reviewed the supplied changed files against the witness specs, consulting dependent interfaces only for their use here. No files changed. `npm run types` passed. Read-only in-memory probes reproduced both `unknown → known` and the missing contrast rendering. The integration suite was not run because its fixtures require filesystem writes.
