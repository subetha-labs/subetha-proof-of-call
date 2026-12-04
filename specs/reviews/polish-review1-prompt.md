# Independent review: new landing page, pinned showcase records and unified report style (branch `demo-polish-2`)

You are in the repository root of `subetha-proof-of-call` on branch `demo-polish-2` (read-only). `main` already contains the reviewed live service and agent mode. This branch changes presentation: `/` becomes a showcase page ("Your agent says it checked. Did it?"), the run form moves to `/run`, pinned recorded runs are served under `/showcase/<slug>` (JSON) and `/showcase/<slug>/report`, reports get one visual language with three marks (CALL VERIFIED, QUOTE MATCHED, NOT CHECKED) and no green, and the task report is reordered. Read `specs/demo-concept.md` for the intent. The diff against `main` follows (large; read files where needed: `live/src/{server,guide}.ts`, `live/public/*`, `agents/requester/src/{report,task-report}.ts`, `showcase/`, `tests/live-showcase.test.ts`).

This service is public and unauthenticated. Review:
1. Security of the new serving code: `/showcase/*` path handling (traversal, encoded paths, slug validation, file reads only at start), content types, CSP and other headers on the new pages, the inline-script/style situation of `showcase.html`, any new XSS surface (pinned record fields, answer text, demonstrator notes, origin/host reflected into the "Connect your agent" command — can a crafted Host or X-Forwarded-Host header inject text into the page or into `/llms.txt`?), open redirects, caching headers.
2. Regressions: did moving the run form to `/run` or the report/style changes break the reviewed behaviour of `/api/*`, `/runs/*`, `/tasks/*`, `/mcp`, the output guard, or rate limits? Does `/` now do anything that costs funds or Router capacity (it must not)?
3. Honesty of the presentation, which is the main risk of this change: wherever a mark, headline, colour or sentence could make a skimming judge believe (a) the answer is correct, (b) a third party can verify this without trusting the Router, (c) the recorded pair are live runs, (d) Worker B was proven to be lying, or (e) an external agent itself made the API call when the service made it on its behalf — quote the exact string and file and propose a replacement. Check that recorded examples are labelled as recorded with timestamps, that the "false on purpose" claim is explained where it is shown, that paid-but-unverified payments stay visible, and that "Not checked" limits are present on every page that shows a mark.
4. Pinned records: anything secret or environment-specific in `showcase/*/record.json` or the rendered reports; consistency between the page copy and the record contents (amounts, counts, timestamps, hashes).
5. Accessibility and robustness basics that would embarrass in a recording: status conveyed by text not colour alone, focus order of the reveal and value-inspection interactions, behaviour without JavaScript, very narrow widths, long hashes.
6. Tests: gaps for the above.

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Findings as `must` (blocks putting this on the public host) / `should` / `nit` with file, line, concrete scenario or the exact misleading string, and the smallest fix. No padding.

---

## Diff against main

