# Independent review (lane U, task T8): the walletless `/hire` page on the live demo (branch `task/witness-hire-page`, base `origin/task/witness-integration`)

You are in the repository root of `subetha-proof-of-call` (read-only). The witness specs are the authority:
`specs/witness-requirements.md` (H-1..H-4, N-4, N-5, sections 5 claims and 6 non-claims), `specs/witness-design.md`
(4.5 the scheduler owns only executor jobs, 8 sponsor policy and server-side fetch guard, 10 `/hire`, 13 lanes),
`specs/witness-tasks.md` T8. The diff follows this prompt. Do not review the requester core, the worker service, the
witness gateway or the toolkit themselves (other lanes, reviewed earlier); review how this diff uses them.

What the diff does: `live/src/hire.ts` (new) is a `HireDesk`: a sponsored requester (team Base Sepolia test funds,
operated by SubEtha) that hires an ENS-named worker through the same requester code as the toolkit (`ensHireSeam` →
`hireEns` → hire orchestrator, `WitnessTransport` against the witness origin, the pinned transport to the worker). It
admits each hire through the live service's existing gate (`admitTask`: rate limits, pause, durable budget
reservation; `settleTask` from the requester's ledgers), adds a sponsor allowlist, one hire at a time, at most two
APIs from the witness catalogue under fixed caps, a fixed instruction, its own hire and ENS-lookup rate limits, quote
pacing, and a paid gate (new `LiveService.paidGate()`, no lab ticket) before every quote and signature. JSON
endpoints `GET /api/hire`, `POST /api/hire/resolve`, `POST /api/hire`, `GET /api/hire/{id}`; pages `/hire`,
`/hire/{id}` (with a server-rendered no-JavaScript summary) and `live/public/hire.js`. The no-call contrast is the
labelled ENS no-call worker when `HIRE_NOCALL_NAME` is set, else a local labelled no-call worker that hands in the
hired worker's answer and claims without any call. Off by default (`HIRE_ENABLED=0`): then no route, no link and no
guide text. Recovery: a hire left open by a crash is not resumed; its reservation is settled from its own ledgers.

Context: hackathon (ENS prize needs a working live demo where a judge without a wallet sees an agent found by ENS
name being hired and audited); feature freeze 2026-12-06 18:00 JST. Findings must be actionable within hours.

Check, in this priority order, and say for each: ok / finding (must / should / nit), with file and line.

1. **Abuse of sponsored funds.** Can a visitor (or a page in another site, a crawler, a replayed or concurrent request)
   make the sponsored requester spend more than the configured caps, more often than the rate limits, for a name off
   the allowlist, for an API outside the catalogue or above the per-call cap, or after paid work was paused or the
   service began stopping? Is the reservation on disk before anything is signed, settled exactly once, never
   released while a payment's outcome is unknown, and is an ambiguous ending counted toward the existing pause? Does
   the recovery path (crash during a hire) ever buy again, double-settle, release too little, or let the agent
   tasks' recovery mis-handle a hire's reservation? Is any ordering in `start()` racy (two POSTs at once)?
2. **Honesty of every displayed claim.** Compare every label and state the page and the JSON show (steps
   `challenge_signed`, per call `policy` / `paid` / `witnessed` / `verified`, the answer signature, "quote matched",
   spending, the contrast, the sponsor and common-operator lines) with what the record actually establishes
   (requirements sections 5 and 6, design 7.1/7.2). Anything overstated, a state shown as passed when it is only
   pending or unknown, a "paid" that may not have been paid, the local contrast presented as more than it is, or a
   missing disclosure (executor sees plaintext; Verifier sees the request incl. payment header but not the response
   body; SubEtha operates requester, witness and demo worker; what the ENS signature does and does not say; answer
   correctness not checked; no refunds)?
3. **XSS / injection from attacker-controlled data.** ENS text records (`agent-context`, `agent-endpoint[mcp]`,
   `agent-endpoint[web]`), the worker's answer and claims, API ids and reason codes. Check `hire.js` (textContent
   only? any HTML sink? link construction and the href allowlist), `hireNoscript` (escaping, links), the JSON
   responses (content type, CSP), the guard, bidi/control-character stripping, and whether any of this text can
   become a link, a URL the service fetches, a header, a log line or a file path.
4. **SSRF via names.** Can a visitor make the service contact a host of their choosing (resolve must contact only the
   ENS RPC; a hire only an allowlisted name's resolved endpoint through the pinned, address-checked transport)? Is the
   name normalized before use everywhere? Any way the witness origin, Router URL or catalogue come from a request?
5. **Rate limits and resource use.** Hires, look-ups (per address, global, concurrency), the info endpoint (catalogue
   fetch cached?), polling of `GET /api/hire/{id}` (files read per request), the one-at-a-time rule, the interaction
   with the existing per-address in-flight limit and body limits, and retention of hire directories.
6. **Integration correctness.** Wiring in `main.ts` (configuration errors name variables only; secrets added to the
   output guard; recovery order before the agent tasks' recovery; stop), `server.ts` routes (GET only reads; POST
   needs JSON; cross-site refused; 404 when off; H-4: `/`, `/run`, `/mcp`, `/llms.txt` keep their meaning), the
   guides (`llms.txt`, `/api`) telling an assistant how to drive `/hire` with curl, and the tests (doubles for ENS,
   worker, gateway; do they assert the claims above?).

Write the verdict first: APPROVE or REVISE. Then the numbered findings, each tagged must / should / nit, each with a
concrete fix. Keep it under 1500 words.
