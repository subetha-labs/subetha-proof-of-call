REQUEST_CHANGES

The declared boundary is reasonable. Two MUSTs remain inside it:

- **MUST — `agents/requester/src/task-verdict.ts:371`**: `ledgerVerdict.some(entry => entry.verified)` accepts truthy non-booleans. Changing a clean call’s ledger verdict to `"verified":"false"` still produces VERIFIED. Confirmed with an in-memory reproduction through `currentCallCounts` and `verificationOf`. Validate the field and require `=== true`.

- **MUST — `live/src/hire.ts:1134`**: A sub-worker ending damaged to `"done "` passes the nonempty-string check. At line 1743, `CODE` rejects it and drops the ending; line 1905 then accepts its absence. Otherwise clean nested records remain VERIFIED. Validate the input version and ending consistently, treating invalid values as unreadable records.

SHOULD / NIT: None.

Reviewed the supplied diff and supporting requester readers. `npm run types` and `git diff --check` passed. Files unchanged; filesystem-writing tests were not run under read-only constraints.
