VERDICT: APPROVE WITH CHANGES

| Original finding | Status | Evidence |
|---|---|---|
| Partial values highlighted as matched — must | Fixed | `task-report.ts:160` and `showcase.js:167` use the verdict’s token rule, including decimal, sign and word boundaries. |
| Standalone pinned reports lack recording metadata — must | Fixed | All five reports include the dated controlled-demonstration banner and escaped arrangement note before the answer; `record.ts:172` preserves this when regenerating. |
| Connected-agent execution attribution — should | Fixed | `showcase.html:113`, `index.html:74` and `guide.ts:38` identify the service as executor; the guide no longer claims proof establishes who executed it. |
| Reveal focus and announcement — should | Fixed | `showcase.js:136` announces reveal/collapse, focuses the revealed paragraph and restores button focus on collapse. |
| Fresh-run link fails without JavaScript — should | Fixed | `server.ts:161` rewrites the served anchor to `/run` before JavaScript executes. |
| Behavioral coverage — should | Partially | Requested serving, guard, immutability, inspection and width assertions exist. Keyboard traversal is inferred from DOM order rather than exercised with keyboard input. |

- **should — `live/src/agent-tasks.ts:893`: unavailable verdict falsely becomes `none_submitted`.** Submit nonempty claims, then let `steps.finish` fail: both the stored record and MCP result report `quotes: "none_submitted"`. No comparison does **not** establish no submission. `decided: false` mitigates this but does not make the field honest. Smallest fix: omit `quotes` when the verdict or recognized quote summary is unavailable; add a failure test with nonempty claims. This is follow-up, not a public-host blocker: it does not falsely certify a call or quote.

- **should — `tests/live-showcase.test.ts:602`: keyboard coverage overstates what it tests.** `.click()` and `compareDocumentPosition()` establish focus placement and document order, not actual Tab traversal or spoken announcements. Smallest fix: exercise Enter/Space, successive Tab presses and collapse through browser keyboard automation; separately check announcement behavior with a screen reader.

- **nit — `specs/agent-mode.md:70`: summary documentation still omits `none_submitted`.** Add the zero-claim case. Existing pinned refusal data also retains historical `none_matched` (`showcase/refused-before-payment/record.json:120`); document that legacy representation if preserving immutable recordings.

The `tokenAt` extraction does **not weaken the verdict rule**: predicates, search advancement and empty-string handling are unchanged. Successful zero-claim verdicts propagate correctly through the protocol type, record, MCP result and headline; no incompatible runtime consumer was found.

Production `main.ts:99` never supplies `advertiseAgentTasks`; advertising and endpoint availability both derive from `tasks`. Guide commands use the configured public origin, otherwise only allowlisted localhost/127.0.0.1 Host values; forwarded hosts are ignored. The duration window retains five verified measurements. Client notes explicitly distinguish untested instructions and speculation from tested behavior. Live report generation does not supply `recorded`, so it does not show the pinned banner.

**No remaining must blocks deployment to the dedicated public testnet host.** Reviewed the requested source/assets, pinned reports, production wiring and relevant tests; changed no files. `npm run types` passed. Vitest stopped before execution because its configuration cache requires a prohibited write; browser checks were not executed.
