# Independent re-review (round 2): witness (design c) specs v1.1 (branch `task/witness-c`)

You are in the repository root of `subetha-proof-of-call` on branch `task/witness-c` (read-only). Round 1 reviewed
draft v1 of `specs/witness-requirements.md`, `specs/witness-design.md` and `specs/witness-tasks.md` and returned
REVISE with 7 must and 13 should findings. Its output follows this prompt, then the three revised documents (v1.1).
`git diff HEAD~1 -- specs/` shows exactly what changed. The design's section 16 maps each finding to where it was
applied.

Context (unchanged): ETHGlobal hackathon, freeze 2026-12-06 18:00 JST, about 35 elapsed build hours with parallel
implementation lanes; testnet only; SubEtha operates Router + TLS executor + loopback Verifier as an explicitly
trusted witness; the requester pays with its own key and keeps its own record; the worker is found by ENS name and
only chooses permitted calls. No code is written yet. You may read the repository code to check claims.

Do this:

1. For each round-1 finding: is it resolved by v1.1? Answer `resolved`, `partly` (say what is missing) or `not
   resolved`, one line each.
2. New problems introduced by v1.1, with the same priorities as round 1: security of the execution gateway binding;
   correctness of the state machines (execution, seq, worker tools) and recovery; honesty of claims; feasibility in
   about 35 elapsed hours; file ownership.

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. New findings
as `must` (blocks starting implementation) / `should` / `nit`, each with document, section, concrete scenario and the
smallest fix. No padding.

---

## Round 1 output

