REQUEST_CHANGES

- **MUST — `live/src/hire.ts:1015–1018`:** A damaged record can restore stale VERIFIED status. For example, `hire.json` containing only its valid version passes `readHire`, then throws when `partView` accesses `record.worker.kind`. The catch falls back to the previously clean saved fields. Distinguish “home absent” from “records unreadable”; the latter must yield incomplete/FINISHED. Guard rejection at line 1053 has the same fallback issue.
- **MUST — `live/src/hire.ts:1009–1051`:** Saved-view reconstruction is uncached. Every detail GET repeats synchronous reads; `/api/hires` repeats them for ten entries, including delegated verdict calculation and response-body reads. The one-second cache at line 993 covers only running hires. Add bounded caching shared by detail and recent-list paths so clients cannot repeatedly trigger this work.

**SHOULD / NIT:** None.

The two round-3 cases are fixed on normal paths: stored decisions are recomputed, and a reserved child call with a null ledger count cannot use the budget fallback. Clean plain, nested, and old-shape nested cases have regression coverage. `hire-input.json` contributes only `ended`; reconstructed output passes the guard.

Reviewed hire implementation, server routes, record readers, and relevant tests. `npm run types` passed. Runtime tests were not run because they write fixtures and this review is read-only.
