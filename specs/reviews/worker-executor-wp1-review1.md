REQUEST_CHANGES

1. **MUST — `packages/protocol/src/execution-grant.ts:1085`; `tests/execution-grant-protocol.test.ts:1423` — Missing required retry delay is accepted.**  
   Design §3.5 specifies `no_capacity` **with `retryAfterMs`**. The parser accepts `{ok:false, reason:"no_capacity"}`, and the test freezes that contradictory behavior. A worker omitting the delay is consequently treated as conforming, leaving the requester without the specified backoff information. Require `retryAfterMs` exactly for `no_capacity`, retain its bounds, and change this test to expect rejection. The shared optional TypeScript member accommodates the other refusal codes; it does not override the table’s conditional requirement.

2. **SHOULD — `packages/protocol/src/execution-grant.ts:1200` — Duplicate response keys are silently collapsed.**  
   Confirmed that `{"ok":false,"reason":"executor_off","reason":"execution_not_found"}` parses successfully as `execution_not_found`. Subsequent exact-key checks cannot detect the ambiguity. Reject duplicate keys, including escaped equivalents and nested duplicates, before producing the parsed object. Ordinary response whitespace/key ordering need not be rejected: the sibling response reader deliberately permits those. Registration and grantee-header canonical decoding already reject duplicates correctly.

3. **SHOULD — `packages/protocol/src/execution-grant.ts:1737` — Operator interpolation can introduce an unquoted assertion.**  
   `runLabel(false, "X. The proof identifies the worker")` emits that forbidden assertion as prose. This also defeats the test’s stated protection against operators adding sentences. Render the operator as an explicitly quoted, escaped name and add punctuation/quotation-injection vectors. Do not restrict legitimate operator names unnecessarily.

The remaining protocol review found no signing collision or missing binding:

- All nine signing headers are distinct and prefix-separated. Grant, grantee request, statement, acceptance v2 and answer v2 bind the specified fields; numeric and line encodings are canonical.
- Classification reads no purchase state, so its ordering introduces no purchase-existence oracle. Authentication, equal-work signature recovery and uniform purchase-dependent errors remain the front’s responsibility. The fixed 404 body is correct. Error builders permit a view only for `grant_exists`; callers must reserve that code for the owner route.
- Task v2 uses `validTarget` and delegates v1 rules to `parseTaskBody`. Target rows are injective for unique API ids and independent of input order. Target comparison preserves byte equality, and the projection removes every target. Neither task version parses as the other.
- `handoverSha256` covers every accepted member except `taskSecret`. Reservation-id grammar, refusal sets and raw-byte response hashing are otherwise consistent. The 512 KiB reader checks size before parsing.
- All frozen 4A names/signatures are present. Additive helpers are reasonable. `AcceptedApiTarget` avoids the existing `ApiTarget` export collision.

The twelve module decisions:

| Decision | Judgment |
|---|---|
| 1 | Accept: grants must name routable purchases. |
| 2 | Accept: credential rejection on attach and exact registration content type are explicit, deterministic restrictions. |
| 3 | Accept: canonical registration bytes are a defensible new-format restriction; consumers must use `grantBody`. |
| 4 | Accept: design §3.3 explicitly requires monotonic times. A backward clock makes evidence unusable, conservatively preventing attribution; integration must handle this without crashing or claiming no session existed. |
| 5 | Accept: preserve mismatching claim evidence for attribution checks. |
| 6 | Accept: no session-view leakage through error envelopes. |
| 7 | **Reject in part:** require the `no_capacity` retry delay. Other choices are acceptable. |
| 8 | Accept: shape checking is distinct from attribution. Consumers must preserve the verified/not-attributed distinction when evidence is missing or malformed. |
| 9 | Accept: design §7.2 verifies the grant signer against the hire requester; `sponsored:` cannot supply that address. |
| 10 | Accept: frozen 4A supply v2 has no `reason`. |
| 11 | Accept: privacy wording derives from the central function. |
| 12 | Accept the wording, with the operator-quoting improvement above. |

Recommendations on the open points:

- **Acceptance output:** unchanged `{accepted, signer, signature}` is sufficient if R rebuilds the complete text using its own task/hire/origin and published pin, then verifies against the pinned worker address. Prefer retaining that contract now. Multiple acceptable pins can be tried explicitly; never trust an unsigned returned commitment.
- **WD-3 wording:** add a shared formatter through a coordinator-approved 4A amendment before WR2/WR3 duplicate it. Its absence is not a missing frozen WP1 export.
- **`requester-executor-disclosure`:** resolve the generator mapping explicitly with WR2/WD1 ownership. It is a region identifier, not an existing exported function name; do not invent an undocumented alias in consumers.

The tests contain genuine fixed text, digest and EIP-191 signature vectors, with substantial field-mutation coverage; they are not merely implementation round-trips. Remaining useful negatives include duplicate worker-response keys and operator injection. The claimed “both response-size limits” coverage only exercises the 512 KiB reader boundary; the 256 KiB limit is asserted as a constant, not exercised at its boundary.

Reviewed changes are confined to the three authorized files; `index.ts` adds exactly one line. The existing v1 files and session tests are unchanged. An untracked `node_modules` entry also exists outside the reviewed diff.

Checks: TypeScript and `git diff --check` passed. Focused tests passed **127/127** using `--configLoader native`; the ordinary command was blocked by Vite’s temporary-config write.

Not verified: the full suite, downstream consumers, live authentication/timing behavior, or WX experiment gates.
