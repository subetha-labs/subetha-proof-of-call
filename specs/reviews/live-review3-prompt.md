# Independent review 3: second round of fixes to the public live demo service (`live/`)

You are in the repository root of `subetha-proof-of-call` (read-only), at a commit that includes the second round of fixes. Review 2 is in `.claude_workflow/local/live-review2.md` (REVISE: 3 new must — corrupt budget file, missing budget file, clock rollback — and 9 should). The diff of the second-round fix commits follows. Read full files where needed (`live/src/*.ts`, `live/src/supervise.mjs`, `live/public/*`, `live/DEPLOY.md`, `tests/live-*.test.ts`).

For each of the 12 findings of review 2, say whether it is fixed correctly and completely and whether the fix introduced a new problem. Check in particular: whole-file validation of the budget before use and the refusal to reconcile or overwrite a broken file; explicit one-time `init-budget` and its refusal conditions; the day high-water mark; `supervise.mjs` and bounded group cleanup (can a tool outlive the supervisor; can the service hang or wrongly exit); the cancellation gate before the paid step; the clean public projection and private `recovery/` state (can recovery state be served; does the projection lose information needed to count spending); report publication (private write → check → atomic publish; only named reports served); the service-owned usage file; per-address in-progress request cap and body deadline; the pause after consecutive ambiguous outcomes and `resume-paid`; the systemd unit and Caddy snippet in `live/DEPLOY.md`.

Scope of the verdict: this service will run on a dedicated small host, with a testnet-only requester key funded with about 2 test USDC and a co-hosted Router whose own lifetime budget is small. Say explicitly whether anything remaining should block switching paid runs ON for the public in that setting (a `must`), versus hardening that can follow (`should`). Do not re-litigate findings already marked fixed in review 2 unless the new commits broke them.

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Then the 12-row table (fixed / partially / not fixed, one line each), then new findings as `must` / `should` / `nit` with file, line, a concrete scenario and the smallest fix. No padding.

---

## Diff of the second-round fix commits

