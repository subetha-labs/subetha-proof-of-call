# T7 catalogue fix: independent review (Codex CLI, model gpt-6-astra, read-only sandbox)

## Round 1

**REVISE**

1. **Medium — `packages/toolkit/src/setup.ts:101`: the “no ceiling” value rejects valid catalogues.** Provider amounts permit 18 digits, exceeding `Number.MAX_SAFE_INTEGER`. A catalogue containing only a provider priced at `"9007199254740992"` passes provider validation but fails setup with `witness_catalogue_above_ceiling`, despite MCP supporting a sufficient configured ceiling. Use validation without filtering, or a ceiling covering the entire accepted range; add a boundary regression test.

2. **Low — `tests/requester-remote/toolkit.test.ts:259`: missing SRS masks the no-write assertion.** `srsFile: ... "no-srs"` independently prevents configuration writing. The diagnostic assertion tests detection, but the test does not establish that catalogue rejection blocks otherwise successful setup. Stub prerequisites successfully and check that a valid catalogue writes configuration while the malformed one does not.

Reviewed all four changed files plus the toolkit parser/MCP, requester provider parser, witness gateway/startup, and live API configuration. The example terms match; no incompatible catalogue consumer was found. The `witness` assignment and final write guard are correctly placed.

TypeScript checking passed. Tests were not run because their fixtures require filesystem writes, contrary to this review’s read-only constraint.

## Round 2

**APPROVE** — no actionable findings.

1. **Resolved:** `packages/toolkit/src/setup.ts:102` — `10n ** 18n` exceeds every amount accepted by the 18-digit provider validator. Validation precedes assigning `witness`, and failure prevents configuration writing.
2. **Resolved:** `tests/requester-remote/toolkit.test.ts:265` — successful positive controls, including the maximum valid amount, establish that catalogue rejection causes the no-write result. The SRS mock delegates other paths to the real check.
3. **Compatibility:** Reviewed the catalogue example, deployment note, gateway/main, toolkit consumers, and live API configuration. Values match; the gateway passes the catalogue through, and `/hire` does not consume its shape.

Focused tests could not start: the read-only sandbox blocked Vitest’s `.vite-temp` write. Reported suite results were not independently verified.
