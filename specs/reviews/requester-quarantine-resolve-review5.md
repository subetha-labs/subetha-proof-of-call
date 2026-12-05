APPROVE

- **MUST 1 — Resolved (§3.5 rule 2; Q-3).** Every H state publication must be durable before any removal. Exhausted and expired `session_done` cases explicitly test kills between publication and cleanup; retry removes the remaining directories from the terminal state.
- **MUST 2 — Resolved (§3.5 rule 1; Q-3).** Ledger `call_verdict` takes precedence over the state table. Terminalization matches `cleanupDecided`’s rule, and cleanup includes committed output even with attempts and time remaining. A verdict file alone does not qualify.
  **Deviation accepted:** leaving `bundle.local.json` to the sweep preserves the command’s explicit promise. It retains ciphertext, not forbidden session plaintext, and grants no further proof or verdict authority.
- **MUST 3 — Resolved (§3.2; Q-9).** Claims are validated by the transport at mutation time against its own home. Session validation requires both the private ownership table and a fresh acquisition-token check. Q-9 covers the three specified stale/foreign cases.
- **SHOULD 4 — Resolved (§3.5 rule 3; Q-3).** Temporary bundle files are removed for every held-back call, including exhausted, expired and missing-output cases.

**Nonblocking SHOULD — §3.2 wording:** “The paths inside `#owned` pass their session lock” should say “pass `{ session: n }`.” Literally passing the lock object contradicts the explicit interface above it; that interface and the review gate otherwise make the intended requirement clear.

Consistency checks passed: `holds` is the read-only CR3 extension anticipated by approved lock §3.6; task dependencies and whole-file reservations align with its §5. The new `isHeld()` belongs to the already-reserved transport file and changes observation, not C1 acquisition/takeover rules. No additional blocking regression found.

Reviewed the resolver specification against the approved lock specification and relevant existing transport code. No files changed. Implementation, actual kill tests and durability behavior remain unverified; these are specified acceptance tests, not executed results. The untracked lock document’s unchanged status cannot be independently established from Git.
