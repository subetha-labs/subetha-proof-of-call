# Independent review (round 3, task T1): witness (design c) T1 findings and the full specs v1.3 (branch `task/witness-c`)

You are in the repository root of `subetha-proof-of-call` on branch `task/witness-c` (read-only). Rounds 1 and 2
reviewed `specs/witness-requirements.md`, `specs/witness-design.md` and `specs/witness-tasks.md` (drafts v1 and v1.1)
and both returned REVISE; every finding was applied (v1.1, v1.2). v1.2 was not reviewed again. Task T1 then answered
the design's open questions C1–C9 by reading the Router (public `subetha-router`, commit `6393ef7`), the private zkTLS
lab (behaviour only), this repository's `live/` service and the demo-host deployment notes, and by one local
experiment with fixture inputs (C2). The answers are in the design's new section 14.1 ("T1 findings"); the design
changes they forced are in 4.2 (steps 9–10), 4.3, 4.4, 4.6, 5.3, 6.1, 6.3, 7.3, 8 and 12, and the tasks document
(T2a–T3b, hours, schedule, human-sensitive steps). `git diff HEAD -- specs/` (uncommitted at the time of this review)
or the documents themselves show the change; the three documents follow this prompt in full.

Context (unchanged): ETHGlobal hackathon, freeze 2026-12-06 18:00 JST, about 35 elapsed build hours with parallel
implementation lanes; testnet only; SubEtha operates Router + TLS executor + loopback Verifier as an explicitly
trusted witness; the requester pays with its own key and keeps its own record; the worker is found by ENS name and
only chooses permitted calls. No code is written yet. You cannot read the Router or the lab; judge the T1 findings for
internal consistency, for whether each stated consequence follows from the stated evidence, and against this
repository's code where it is cited (`live/DEPLOY.md`, `agents/requester/src/plan-call.ts`,
`packages/runtime/src/lab.ts`).

Do this:

1. For each of C1–C9: does the recorded consequence follow from the recorded evidence, and is the design change
   complete (every section and task that depended on the old assumption updated)? One line each: `ok`, or the gap.
2. Review the whole v1.3 specs for remaining problems, with these priorities: security of the execution gateway
   binding (ownership, payer signature, the final order now taken from the Router's work directory as a bearer
   secret); correctness of the state machines and recovery (the removed transient scopes and the new containment
   check, re-prove, the runtime directory surviving restarts); honesty of claims and non-claims; feasibility in the
   remaining hours (T3b now required, plus an owner decision to run a Router branch build before merge);
   consistency between the three documents (stale references to replaced mechanisms).
3. Freeze readiness: can the interfaces in `packages/protocol/src/witness.ts` (formats, signing texts, canonical
   final-order bytes, port signatures) be frozen now? Say what, if anything, must change first.

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Findings as
`must` (blocks the freeze or starting implementation) / `should` / `nit`, each with document, section, concrete
scenario and the smallest fix. No padding.

---
