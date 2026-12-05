REQUEST_CHANGES

Round-1 findings:

1. **Resolved:** `no_capacity` requires a bounded `retryAfterMs`; other refusal codes forbid it.
2. **Partly resolved:** both worker JSON readers reject duplicate keys, including nested and escaped equivalents. Grant views and grant errors remain affected.
3. **Resolved:** operator names are quoted with backslashes and quotes escaped; punctuation-injection tests cover the original scenario.

**SHOULD — `packages/protocol/src/execution-grant.ts:698` (`parseGrantError`), and `:441` (`parseGrantView`) — Provide a duplicate-safe grant-response reader.**  
Confirmed that `parseSessionJson` followed by `parseGrantError(404, …)` accepts `{"error":"grant_not_registered","error":"grant_not_found"}` as `grant_not_found`. Likewise, duplicate `claim.path` or `attachedBy` members in an otherwise valid view are collapsed before attribution checks. The parsed-value functions cannot recover that ambiguity.

Within WP1’s own file, export a grant-response text/byte reader using the duplicate scanner and the existing **16 KiB `MAX_SESSION_RESPONSE_BYTES`** limit. Document it as the required predecessor to both object parsers. Leave the committed session reader unchanged. This remains a SHOULD; I found no concrete signature bypass warranting escalation to MUST.

No new defects found in the revised scanner or formatters:

- Escape and surrogate-equivalence probes rejected duplicates correctly.
- Deep inputs up to 250,000 nested arrays failed without stack overflow; an overwritten deep subtree also rejected. The scanner is iterative, with linear scanning and bounded input size.
- `attributionLine` matches the coordinator-approved wording and evidence names, and rejects attribution without verification.
- The acceptance-output clarification is consistent with requester reconstruction against acceptable pins.

Reviewed files: `execution-grant.ts`, its `index.ts` export, and `execution-grant-protocol.test.ts`. Focused tests passed **93/93**; TypeScript and `git diff --check` passed. No files changed.

Could not verify: the full suite, downstream reader adoption, rendered quotation handling in consumers, live authentication/timing behavior, or WX experiment gates.
