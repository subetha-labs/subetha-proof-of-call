# Independent review: submission documentation for the witness / toolkit / ENS work (docs only)

You are reviewing a documentation-only diff in the public hackathon repository SubEtha Proof of Call (ETHGlobal
Agentic Markets, Continuity track). The repository is the current working directory; read any file you need. The diff
against the base commit follows this prompt.

Changed files: `README.md`, `docs/SUBMISSION.md`, `docs/HACKATHON.md`, `docs/ARCHITECTURE.md`, `docs/AI-USAGE.md`,
`specs/reviews/README.md`, `specs/witness-tasks.md` (execution record).

Sources of truth to check against:
- Claims and non-claims: `specs/witness-requirements.md` sections 5 and 6 (and 2, roles).
- Design and topology: `specs/witness-design.md` sections 1, 2, 7, 8, 10, 12.
- ENS: `specs/ens-registration.md` (names, contracts, transactions, records), `packages/identity/src/` (resolver,
  signatures, safe fetch), `agents/requester/src/hire*.ts`, `live/src/hire.ts`, `live/deploy/*.env.example`.
- Toolkit: `packages/toolkit/README.md`, `packages/toolkit/src/`.
- Evidence: `evidence/witness-t7-20261204T174746Z.md` (first real remote hire).
- Review records: every `specs/reviews/witness-*.md` (verdicts and finding counts in the new index rows 23–41) and
  `evidence/witness-t7-20261204T174746Z-review.md`.
- Commit history (`git log`) for the execution record in `specs/witness-tasks.md`.
- Router facts not in this repository (take as given): Router PR #235 (witness facts read; merged 2026-12-04 16:18 UTC;
  Router review request changes then approve) and PR #236 (zkTLS `delivery` source published under `zktls/`;
  pre-existing work from a private repository at commit `2e51fbb`, 2026-10-26, layout and build changes only; merged
  2026-12-04 16:24 UTC; Router review approve with changes, readback approve with changes).

Check, and report findings:

1. **Overclaims against the claims line.** Every statement of what the record establishes must stay within
   requirements section 5, and the non-claims of section 6 must be present where claims are made (README's single
   claims section, SUBMISSION, ARCHITECTURE). In particular: SubEtha's executor sees request and response plaintext;
   the Verifier sees the request including the payment header, not the response body; the requester trusts SubEtha as
   witness and (proxy mode) its provider-facing path; the ENS signature means only "the key this name resolved to when
   hired accepted this task and signed this answer"; common operator disclosure (SubEtha runs the witness and the demo
   worker, and the sponsored requester on /hire). Flag any word such as "proves", "trustless", "verified identity",
   "private", "guarantees" used beyond that.
2. **Accuracy against code and evidence.** Numbers, addresses, transaction links, commit ids, dates, review verdicts
   and must/should counts, the toolkit install and command lines (does `poc mcp` work the way the README says; is the
   package published), the behaviour claimed for ENS records (fresh per hire, pinned block, endpoint pinning, wrong key
   refused before payment, no hard-coded name/endpoint/key), and what is live versus built.
3. **Judge first-30-seconds clarity.** Is the top of README.md (title through "Three ways in") crisp: one sentence
   of what it is, three ways in, one obvious link to click? Anything redundant or confusing on the first screen?
4. **ENS prize criteria fit** ("Best Integration of AI Agents with ENSv2": ENS must improve identity or
   discoverability, not cosmetic; names registered on Sepolia or Mainnet and resolving; no hard-coded values; a link to
   a working live demo). Does `docs/SUBMISSION.md`'s ENS section make each criterion easy to verify, and are its honest
   limits and feedback accurate?
5. **Disclosure.** Is the pre-existing vs. new split (HACKATHON.md, README table, SUBMISSION) correct and consistent,
   especially for the zkTLS source publication (pre-existing, published during the event) and Router PR #235 (new)?
6. Secrets or local absolute paths in the diff.

Format: first line `VERDICT: APPROVE`, `APPROVE WITH CHANGES` or `REVISE`. Then numbered findings, each tagged
**must** (wrong, overclaiming or misleading; blocks submission), **should** (clear improvement) or **nit**, with file
and line and a concrete fix. End with what you checked and could not check. Do not modify files.

The diff:

(`git diff d144566` of the working tree was appended here; it is not copied — the change is the commit itself.)
