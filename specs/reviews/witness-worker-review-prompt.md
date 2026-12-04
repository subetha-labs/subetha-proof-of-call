# Independent review (lane W, tasks T5a, T5b, T5c): ENS resolver, safe fetch, signatures, hireable worker service (branch `task/witness-worker`, base `task/witness-c`)

You are in the repository root of `subetha-proof-of-call` (read-only). The witness specs (`specs/witness-requirements.md`,
`specs/witness-design.md` v1.3, `specs/witness-tasks.md`) and the frozen shared formats
(`packages/protocol/src/witness.ts`, reviewed in round 4) are the authority; this diff implements lane W of design
section 13 and must not change the frozen module. The diff follows this prompt. Read the design sections 7 (signing
texts), 8 (ENS resolver and server-side fetch guard), 9 (worker service, `CallPort`), 13 (lanes), 14.1 C7 and 14.2,
and requirements K-1..K-8, N-1..N-6, AT-7, AT-11.

New files: `packages/identity/src/{ens,safe-fetch,sign,resolve-cli}.ts`, `agents/worker-service/src/{config,store,
service,mcp,brain,main}.ts`, tests under `tests/identity/` and `tests/worker-service/`. Changed:
`agents/worker/src/agent.ts` (`BrainApi`, file-based `CallPort` in `runAgent`, `runBrainWithPort`) and
`agents/worker/src/brains.ts` (`turnPrompt` for APIs without host, labelled `memoryOnlyBrain`). Context: hackathon,
feature freeze 2026-12-06 18:00 JST; lane R (hire orchestrator) will drive this worker over MCP through the pinned
transport, and the sponsored requester on the witness host uses the same safe fetch.

Check, in this priority order, and say for each: ok / finding.

1. **SSRF and DNS rebinding (N-4, AT-11).** Address normalization (IPv4-mapped incl. hex form, IPv4-compatible,
   NAT64, 6to4) and the refused ranges of design 8 in both families, including the metadata addresses; mixed DNS
   answers; IP-literal hosts; that every request (MCP initialization and every later exchange) connects only to the
   pinned address with no re-resolution (the `lookup` option, `agent: false`, the `connect`-time destination check),
   SNI and Host are the hostname, the certificate is validated, redirects are never followed, the body is bounded
   before buffering, and the time bound holds. Can any path reach a different address, follow a redirect, or read
   unbounded data? Are the tests asserting the actual socket destination?
2. **ENS pinning (N-1..N-3, N-6, C7).** All reads (address and the three text records) at one block number, the
   hash re-check after the reads, one restart then `ens_unstable`; CCIP-Read off on the client and the
   `OffchainLookup` classification; the refusal codes and their order; `agent-endpoint[mcp]` required and https-only
   with the N-4 URL rule; `[web]` optional; no fallback to configured endpoints or keys; the RPC and the name are
   configuration only. Any way a reorganization or an offchain resolver produces an accepted snapshot?
3. **Signature domain separation and replay (K-2, K-3, K-6, AT-7).** W signs only protocol-builder texts under the
   7.1 sign conditions; R verifies by rebuilding the text from its own values and the resolved address (never W's
   `signer` field), refuses expired acceptances, malformed and high-s signatures; the answer binds the acceptance, the
   answer, the claims and R's own supplied transcript. Are the mutation tests complete (every line of 7.1 and 7.2,
   one changed stored supplied text)? Can an acceptance be replayed to another name, endpoint, requester or hire, or
   an answer to another acceptance? Is the identity key handled safely (0600 check, never echoed, path from config)?
4. **The worker cannot spend (K-7).** No Router address, token, payment credential or funding key reachable from the
   worker service or its brains; the environment guard; the model credential only through the SDK's environment.
5. **Idempotency and persistence (K-4, K-5, design 9).** `accept_task` (identical → stored acceptance, different →
   `task_conflict`, including a different secret), `next_action` re-returning the unsupplied request,
   `supply_result` (identical → ok, conflicting → `supply_conflict`, unknown/future → `seq_unknown`), `get_result`
   unchanged; the task secret required on every later call and only its sha256 stored; atomic publication before
   answering; the restart rule (re-publish, then the fixed restart answer signed over the full transcript; nothing
   pending → restart answer at once); the supply timeout and wall-time paths; that the signed transcript can never
   differ from the stored one (races between `supply_result`, the brain finishing and signing); the open-task,
   turn, request and token bounds; the owner lock.
6. **Conformance.** Lane ownership (design 13: only lane W files changed, the frozen protocol file untouched), the
   local agent-mode flow unchanged by the `agent.ts` / `brains.ts` edits, use of the protocol's `suppliedTextOf`,
   `callOutcomeOf`, parsers and builders, the MCP Host/Origin checks, the labelled no-call worker (K-8), and that
   no secret, key or local path is in the diff.

Report: a verdict (APPROVE / REVISE), then findings as **must** (blocks the lane: security, protocol mismatch, lost
idempotency), **should** (real defect, fix before freeze), **nit**; each with file and line, the problem, and a
concrete fix. Do not rewrite the code; be specific and brief.
