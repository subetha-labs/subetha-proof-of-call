You are an independent reviewer of a change in the public repository subetha-proof-of-call (an ETHGlobal hackathon
submission: a requester agent hires an ENS-named worker agent; every paid API call runs through SubEtha's zkTLS
witness; the requester verifies proofs and compares the worker's quoted values with verified responses). You are in a
read-only sandbox in the repository root; read any file you need. The diff (including new untracked files) is
appended below.

The change has three parts:

1. Evidence: a new record `evidence/witness-hire-20261204T1801Z.md` of two real hires on the public walletless page
   https://demo.subethalabs.com/hire (now live), plus the page's two public JSON answers. Facts from the operator's
   host notes: hire 1 id 155cf60c4d34e70a4af7dfa7, 18:01:16.8 -> 18:01:53 UTC, eth-snapshot only, 11000 atomic in /
   10000 out, verified, signatures valid, 6/6 quotes matched, no-call contrast 0/6; hire 2 id 7ea53ed9aaa28e93a892151b,
   18:03:17.1 -> 18:03:52, hello only, 2000 in / 1000 out, verified, 3/3, contrast 0/3. The README, docs/SUBMISSION.md
   and docs/HACKATHON.md previously said `/hire` was "being deployed"; those qualifiers are removed and the record is
   linked.
2. Owner decisions in docs/AI-USAGE.md corrected: D1 witness on the demo host behind witness.subethalabs.com (Codex
   recommendation, owner accepted); D2 owner chose to make the zkTLS implementation public (minimal lab source imported
   into the public Router repo `zktls/`, PR #236 merged by the owner, home paths removed from compiled circuits,
   bytecode unchanged; requesters build `delivery` from it); D3 ENS names chosen by Claude on the owner's instruction,
   registered on Sepolia via ENSv2; D4 owner approved npm publication of `@subetha/proof-of-call`, not published yet
   (package private until an end-to-end check). Lane-branch merges into the integration branch approved by the owner;
   owner merged Router #235 and #236.
3. Code: verdict `nonClaims` gained witness-mode lines. Requirement: verdicts produced through the witness transport
   must state the witness non-claims (executor sees plaintext; Verifier sees the request incl. payment header but not
   the response body; trust in SubEtha's witness and its provider-facing path; ENS signature scope; common operator
   where applicable), WITHOUT changing the local flow's existing lists (`NON_CLAIMS`, `TASK_NON_CLAIMS`), because saved
   records and showcase pages carry those lists. See packages/protocol/src/types.ts, agents/requester/src/verdict.ts,
   verify.ts, task-verdict.ts, hire.ts, report.ts, live/src/hire.ts and the tests.

Review for:
- correctness: is every verdict produced through the witness transport (verified, unverified, recorded-unverified,
  task verdict of an ENS hire through the toolkit and through /hire) given the witness lines, and every local verdict
  left byte-identical? Anything that compares saved verdicts (audit, showcase, resume paths that return an earlier
  verdict) broken by this?
- wording: are the new non-claims accurate, not overstated or contradictory with the existing lines and with the
  README section "What the requester's record establishes, and what it does not"? Is the evidence record accurate
  against its JSON files, and free of secrets or local paths?
- docs: any remaining "being deployed"/"confirm /hire is live" qualifier or stale owner-decision text; any claim the
  evidence does not support.

Output: a verdict line `VERDICT: APPROVE` or `VERDICT: REVISE`, then findings numbered, each tagged must / should /
nit with file and line and a concrete fix. Be concise.

--- DIFF ---
