# Review 1: preview page restyled like the /hire page

Reviewer: Codex CLI, model `gpt-6-astra`, read-only sandbox, 2026-12-07. Reviewed the diff of
`live/preview/server.ts` against the repository (`tests/preview/preview.test.ts`, `live/public/style.css`).

## Answer (verbatim)

No blockers found. Three should-fix findings:

1. **should-fix — `live/preview/server.ts:1355`: "no call" can mean the result is unavailable.**
   The server marks a run `finished` even when fetching its result fails (lines 984–985), producing an empty calls
   array. The new badge then asserts "no call," although a call may have happened. **Fix:** use "no call recorded" or
   "result unavailable"; only assert "no call" when established by the result.

2. **should-fix — `live/preview/server.ts:1422`: "Hired …" appears before hiring is established.**
   This static heading is shown for submitting runs, requester refusals, and failures before worker acceptance.
   **Fix:** use a neutral heading such as "Run progress" or "Hire …"; show "Hired" only after a valid acceptance.

3. **should-fix — `live/preview/server.ts:1088`: badges cannot wrap on narrow screens.**
   `white-space:nowrap` also applies to the detailed verdict badge, including its reason (line 1331), and long summary
   marks. These can overflow the panel on phones; flex wrapping only wraps between badges. **Fix:** allow outcome
   badges to wrap with `white-space:normal; max-width:100%; overflow-wrap:anywhere`, keeping short timeline marks
   unwrapped.

All previous disclosures remain. Payment and positive attribution/signature conditions look correct; no new DOM-XSS
sink found. The extracted script parses, referenced HTML IDs exist, and CSP hashes remain derived from the actual
strings.

The reviewer could not run the tests (the read-only sandbox refused Vitest's temporary file).

## What was done

- Finding 1: the mark reads "no call recorded".
- Finding 2: the heading reads "Hire <name>" and becomes "Hired <name>" only when the run has a `worker_accepted`
  event with a valid signature.
- Finding 3: the marks above the outcome and the marks inside the fact lists wrap; the timeline marks do not.

Tests after the fixes: `tests/preview` 55 passing.
