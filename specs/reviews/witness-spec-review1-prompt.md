# Independent review: witness (design c) requirements, design and tasks (branch `task/witness-c`)

You are in the repository root of `subetha-proof-of-call` on branch `task/witness-c` (read-only). Three new spec
documents follow this prompt: `specs/witness-requirements.md`, `specs/witness-design.md`, `specs/witness-tasks.md`.
No code has been written for them yet. You may read the repository to check claims about existing code:
`README.md`, `docs/ARCHITECTURE.md`, `specs/requester-agent.md`, `specs/agent-mode.md`,
`agents/requester/src/{plan-call,policy,ledger,verify,verdict,task-verdict,router,serve-task}.ts`,
`agents/worker/src/{work,agent,brains}.ts`, `agents/requester-mcp/src/`, `live/src/`, `packages/protocol/src/`, and
the older ENS prototype (`git show origin/ens-identity:specs/ens-identity.md`,
`git show origin/ens-identity:packages/identity/src/ens.ts`).

Context: ETHGlobal hackathon submission, deadline 2026-12-07 02:00 JST, freeze 2026-12-06 18:00 JST; about 35
elapsed build hours, one author plus parallel implementation agents on non-overlapping files. Testnet only. SubEtha
operates a Router + TLS executor + loopback Verifier on one host as an explicitly trusted witness; the requester
(anywhere) pays with its own key and keeps its own record; a worker (anywhere, found by ENS name) only chooses which
permitted calls to make. The zkTLS lab binary is private and pre-existing; the Router is public (MIT) and
pre-existing.

Review priorities:

1. **Security of the execution gateway binding** (design 4.2–4.4, 5, 7.3). Can anyone other than the paying requester
   start a TLS session for a purchase, choose a target, port or Verifier, run a session twice for one purchase, drive
   S's executor at arbitrary hosts, or cause a second payment? Is the combination "Router principal (shared) +
   `ownerKey` + EIP-191 payer signature over the request, checked against the purchase's recorded inbound payer"
   sound? Replay across witnesses, purchases, time; signature-reuse store; the order of checks (ownership probing,
   cheap checks first); the final-order derivation and its fallback; the latch and restart recovery (can a crash cause
   either a second provider call or a lost bundle?); `GET` retrieval auth (is `ownerKey` alone enough for reading a
   ciphertext bundle?); DoS against the single prover. Is signing an EIP-191 text with the funding key safe?
2. **Correctness**: does the requester-side change (transport interface, ledger events, verify without a worker
   result, hire orchestrator, seq dedupe) preserve the existing invariants of `plan-call` and `verify` (reserve before
   sign, no automatic repurchase, one verification per call)? Are the state machine, idempotency rules and the MCP
   worker protocol (accept/next/supply/get, task secret, bounded turns) complete? Are the signing payloads
   unambiguous and bound to everything they must be (acceptance relay to another name or endpoint, answer bound to
   supplied results)? ENS: pinned-block reads, CCIP-Read off, SSRF guard (DNS rebinding, redirects, IPv6, IPv4-mapped
   addresses), sponsor policy vs ENS failure.
3. **Honesty of claims** (requirements 5–6, design 2, page section): does any sentence claim more than the design
   delivers? In particular: the executor sees plaintext request and response; the Verifier sees the full GET request
   with its payment header but not the undisclosed response body; the ENS signature means only "the key this name
   resolved to when hired accepted this task and signed this answer"; Router-side proof verification (D2-B) is
   labelled; common operator on `/hire`. Anything missing from the non-claims?
4. **Feasibility in ~35 elapsed hours**: are the estimates, dependencies, lanes and the cut line realistic? Is file
   ownership truly non-overlapping (one owner per shared file)? What is the critical path and what should be cut
   earlier? Are the open owner decisions (D1 placement, D2 lab binary, D3 ENS name, D4 npm) sketched well enough
   that work can proceed on either branch?
5. Gaps: acceptance tests that cannot fail or that miss the above; requirements without a design element or vice
   versa; points in design section 14 (to confirm) that should block the freeze.

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Findings as
`must` (blocks starting implementation on this spec) / `should` / `nit`, each with document, section, concrete
scenario and the smallest fix. One line per area found clean. No padding.

---

