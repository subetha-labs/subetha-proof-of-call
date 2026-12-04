# Independent re-review: submission documentation for the witness / toolkit / ENS work (docs only)

Same repository and same scope as round 1 (current working directory; docs-only diff against base `d144566` follows).
Round 1 verdict was REVISE with these findings; the author's changes:

1. must — non-claims incomplete in SUBMISSION and ARCHITECTURE: a "Limits, stated plainly" paragraph added to
   SUBMISSION's full description and a limits paragraph to ARCHITECTURE's witness section, both linking to the README's
   claims section.
2. must — "every verdict carries the same list" was false: README and ARCHITECTURE now say verdicts carry the local
   flow's `nonClaims` list and the witness-specific disclosures are on `/hire` (`live/src/hire.ts` HIRE_DISCLOSURES) and
   in the toolkit README. (No code change: docs-only task.)
3. must — ENS "trust" overclaim: reworded ("found by its ENS name, and its signatures are checked against it … does
   not establish the operator's identity or trustworthiness"); wrong key qualified as a wrong acceptance signer, and a
   wrong answer signature described as found after payment, recorded as invalid.
4. must — "W never holds a key": now "never receives R's funding or decryption keys … (it holds only its own identity
   key)" in README and ARCHITECTURE.
5. must — `/hire` presented as live without evidence: README status row says built, tested with doubles and reviewed,
   being deployed, no recorded `/hire` run yet; HACKATHON's ENS row and checklist say the same; SUBMISSION (text to be
   pasted at submission time) has a "before pasting: confirm /hire is live" note at the top.
6. should — "this repository, all of it": the vendored Router client is excluded explicitly in README, SUBMISSION and
   HACKATHON.
7. should — review index table broken by blank lines: removed.
8. should — "Three ways in" shortened; toolkit prerequisites and install moved to "Run it yourself".

Check that each round-1 finding is resolved, and look for any new overclaim, inaccuracy or inconsistency introduced by
these changes (same criteria as round 1: claims line of `specs/witness-requirements.md` sections 5–6, accuracy against
code and evidence, judge first-30-seconds clarity of the README top, ENS prize criteria fit, disclosure, secrets or
local paths).

Format: first line `VERDICT: APPROVE`, `APPROVE WITH CHANGES` or `REVISE`; then a short table of round-1 findings with
status; then numbered new findings tagged **must** / **should** / **nit** with file, line and fix. Do not modify files.

The diff:

(`git diff d144566` of the working tree was appended here; it is not copied — the change is the commit itself.)
