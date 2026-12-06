REQUEST_CHANGES

- **MUST — `agents/requester/src/transport-worker-executor.ts:728–729`: pre-storage statement selection does not follow the stated “latest answer settles it” rule.** If `execute_call` supplies a valid statement, then collection supplies the same bundle with no statement or an invalid one, `current.statement` prevents recording the new rejection. The earlier statement survives and the call can be attributed. With a different collected bundle, the stale statement instead produces `statement_digest`, masking the actual missing/malformed reason. Conversely, missing → valid retains the obsolete `statementRejected` because updates shallow-merge. Before storage, replace both statement members together, clearing the opposite member. Add wire and typed tests for valid → missing, valid → malformed, changed bundle → missing, and missing → valid with no residual rejection. This is a persistence-policy defect; I found no signature-verification bypass.

**Ruling on (3): acceptable.** Retaining whole-document size, duplicate-key, depth and forbidden-key rejection is a defensible parsing boundary. Verification independence applies once a bounded, unambiguous answer yields an accepted bundle; it need not require salvaging arbitrary invalid documents. A hostile worker already controls bundle availability. Buggy-worker availability is affected, so document this exception explicitly rather than claiming unconditional statement independence.

The shared parser’s bundle-validation block is unchanged. Leniency requires an accepted bundle; envelope and hand-over binding remain enforced. The placeholder cannot satisfy either statement reader. Attribution reconstructs this call’s signed text and checks its signature again. The three older transports are untouched by this diff.

The new untracked test file has direct assertions across wire and typed modes, including rejection reasons, audit agreement and saved-verdict revalidation for all 20 defect rows. Its replay coverage misses the transition identified above.

The proposed documentation locations are appropriate:

| Location | Required clarification |
|---|---|
| Design 3.5 | Keep the worker contract strict; distinguish requester acceptance and document body-level rejection. |
| Design 8.1 | Store accepted bundles independently; record either checked statement evidence or a rejection; explain settlement at storage. |
| Design 8.3 | Explain missing/malformed reasons without relaxing this-call signature checks. |
| Design 10, row 8 | Qualify the row with successful body/envelope/bundle acceptance and subsequent verification checks. |
| Tasks 4A | Add the new reader, defect type and rejection-record contract. |
| WP1 carry-over | Distinguish requester and worker readers; retain raw-reader requirements. |
| WR1 carry-over | Document statement/rejection replacement and freezing after storage. |
| WR2 carry-over | Close the open item only after the replay defect is resolved. |

I reviewed all six changed/new files plus the relevant persistence, attribution and specification paths. `npm run types` passed. Vitest failed before executing tests because the read-only sandbox blocked its `.vite-temp` config write. I could not independently verify runtime outcomes or the seven claimed hand-mutation results; their exact manifest/results and proposed amendment wording were not supplied. No files changed.
