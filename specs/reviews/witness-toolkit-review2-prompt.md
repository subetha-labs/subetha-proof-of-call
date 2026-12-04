You are an independent reviewer. This is round 2 (readback) of a review of the diff appended below (repository subetha-proof-of-call, branch task/witness-requester, the whole staged change). The round-1 prompt is .claude_workflow/local/witness-toolkit-review-prompt.md and its result .claude_workflow/local/witness-toolkit-review.md (read both; read-only).

Round 1 verdict REVISE with 3 MUST and 4 SHOULD. Fixes made:
1. MUST cli.ts: an unknown option is never echoed (fixed message); regression test with `--router-token=<token>` and a bare non-hex token.
2. MUST audit: `trustedLab` (packages/toolkit/src/delivery.ts) checks the delivery binary's sha256 against the one setup recorded at start AND before every run (a replaced binary is never executed; the run returns code null); used by both `poc mcp` and `poc audit`; test replaces the binary after start and checks it did not run.
3. MUST recipient: `routerFromAccess(access, readKey, expectInbound)` refuses an offer whose payTo, network or asset differ from the trusted witness Router recipient / Base Sepolia / test USDC, before the key is read; `poc mcp` passes the recipient trusted at setup; test with A/B disagreement and zero key reads.
4. SHOULD: the witness description is read with a streaming byte limit (`boundedBody`), cancelled on overflow; test with a chunked body without a length header.
5. SHOULD: audit (toolkit and RequesterCore.auditTask) uses the auditor's default answer path for ENS hires (hire record present) and the hand-off answer only for local tasks.
6. SHOULD: `platformRefusal()` at run time in `poc mcp` and `poc audit`.
7. SHOULD: secret files are opened once with O_NOFOLLOW, checked with fstat (type, owner, mode, size) and read bounded from the same descriptor (`readPrivateFile`); symlink test.

Check that each fix is correct and complete, that nothing new is broken, and re-check the round-1 priorities briefly (key handling, package contents, install safety, vendored-code licence, CLI safety). Report MUST / SHOULD / NIT with file:line and a concrete fix, and end with a verdict line: APPROVE, APPROVE WITH CHANGES, or REVISE.

--- DIFF ---
