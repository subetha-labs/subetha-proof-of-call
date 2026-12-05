# Independent review: /hire fixes after a blind judge test (repository subetha-proof-of-call, branch task/witness-integration)

You are reviewing a diff (appended below the prompt) against the repository checked out in the current directory.
Read the surrounding code as needed (live/src/hire.ts, live/src/server.ts, live/src/limits.ts, live/src/guard.ts,
agents/requester/src/hire.ts, packages/protocol/src/witness.ts, packages/identity/src/ens.ts). Do not modify files.

Context: a public testnet demo (`/hire`) lets a walletless visitor hire an AI worker agent found by its ENS name
(Sepolia, ENSv2). A sponsored requester pays with the team's Base Sepolia test USDC. A blind judge's findings:

1. A judge got `429 rate_limited_address` on their first hire (shared IP). Fix: `GET /api/hires` (recent hires, public
   fields only, newest first, bounded), a "Recent live hires" list on `/hire`, a `watch` link (last/running hire) in
   429 and 503-busy answers and on the page; per-address default raised 2/h,4/day -> 3/h,6/day (global hourly limit,
   one-hire-at-a-time and the daily budget unchanged).
2. Each hire now exposes `hire.signedTexts`: the exact acceptance text, the rebuilt answer text, raw signatures and
   the resolved address; `independentCheck` has `cast wallet verify` and viem one-liners.
3. ENS one-liners through the Universal Resolver `resolve()` (direct text()/addr() on ENSv2 PermissionedResolver revert).
   The RPC URL is a placeholder `$SEPOLIA_RPC` on purpose: the service's own ENS_RPC_URL is a value the output guard
   withholds.
4. An on-chain agent directory (`live/src/hire-directory.ts`, `GET /api/hire/directory`): walks the ENSv2 registries
   from the RootRegistry with `getSubregistry`, reads `LabelRegistered` events in <=50,000-block ranges from a
   configured start block, keeps labels with `findOwner != 0`, resolves each (existing resolver), and marks sponsored /
   not sponsored / no agent records. Verified on Sepolia against the real registry.
5. Docs: one consolidated "What this does and does not prove" block in README and SUBMISSION; every earlier non-claim
   must still be present (check the removed lines against the added ones).

Review for: correctness; security (ENS labels and text records and the worker's answer are attacker-controlled: XSS
in the page script and in the no-JavaScript HTML, link injection, shell injection in the copyable commands, output
guard leaks of paths/secrets, unbounded work or memory, RPC amplification by anonymous GETs); sponsored-fund safety
(nothing here may let more hires or more spending through than before beyond the stated per-address change); whether
the rebuilt answer text is exactly what the worker signed; accuracy of every claim in the docs and page text (no claim
stronger than the code supports, no non-claim lost); test adequacy.

Answer with a verdict line `VERDICT: APPROVE` or `VERDICT: REVISE`, then findings, each labelled MUST (blocking), SHOULD
or NIT, with file and line and a concrete fix.

---- DIFF ----
