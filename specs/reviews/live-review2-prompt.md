# Independent re-review: fixes to the public live demo service (`live/`)

You are in the repository root of `subetha-proof-of-call` (read-only), at a commit that includes the fixes. Review 1 is in `.claude_workflow/local/live-review1.md` (REVISE: 3 must, 8 should). The diff of the fix commits follows this prompt. Read the full files where the diff is not enough (`live/src/*.ts`, `live/public/*`, `live/DEPLOY.md`, `tests/live-*.test.ts`).

For each of the 11 findings of review 1, say whether it is fixed correctly and completely, and whether the fix introduced a new problem. In particular:
1. Budget durability: reservations written before a run is accepted; startup reconciliation of open reservations before working files are deleted; behaviour when the budget file is missing, corrupt, truncated mid-write (atomic write?), or unwritable; can any sequence of crashes, restarts, concurrent requests or clock changes (daily window rollover) let spending exceed the daily or lifetime cap; can an attacker cheaply exhaust the budget WITHOUT real spending (e.g. by making runs fail after reservation so the full cap stays counted) and thereby deny service — how bad is it and is it bounded by the rate limits?
2. Payment status from the ledger regardless of stdout; `unknown` handling; the new public field `result.payment`.
3. GET/HEAD side-effect freedom; POST-only creation with JSON content type; CORS/CSRF for the POST (a cross-site form or fetch from another origin triggering a paid run from a visitor's browser — simple-request content types, `Origin` checks, preflight); robots.
4. Process-group termination: correctness on Linux, zombie/orphan handling, the sweep after a normal exit killing something it should not.
5. Stopping state. 6. Settlement wording. 7. Client address behind the proxy (loopback peer + right-most hop; IPv6 forms; the Caddy snippet). 8. Guard before persistence. 9. Pacing compaction (atomicity, losing an active session or the current quote window). 10. Connection and SSE limits, systemd limits. 11. Tests.
Also re-check anything adjacent that the fixes touched, and name any remaining issue that should block exposing this publicly with a funded testnet key.

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Then a table of the 11 findings (fixed / partially / not fixed, one line each), then new findings as `must` / `should` / `nit` with file, line, concrete scenario and smallest fix. No padding.

---

## Diff of the fix commits

