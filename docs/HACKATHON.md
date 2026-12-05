# ETHGlobal Agentic Markets — rules, deadline, checklist, disclosure

Rules below were read on the official pages on 2026-12-04 (JST). Where a point could not be confirmed it
is marked **unverified**. If a page and this file disagree, the page wins.

## Deadline

- **Submission: Sunday, December 6th 2026, 12:00 pm EST** = 17:00 UTC = Monday December 7th 02:00 JST.
  Late submissions are not accepted. Source: <https://ethglobal.com/events/agenticmarkets/info/details>,
  <https://ethglobal.com/events/agenticmarkets/info/start>
- Hacking started 2026-12-03 17:00 UTC (**unverified** on the pages read today; taken from the event schedule).

## What must be submitted

Source: <https://ethglobal.com/events/agenticmarkets/info/details>

- Through the Hacker Dashboard: project title, description, link to the repository.
- A **demo video of 2 to 4 minutes** (uploads outside that range are rejected), at least 720p, not sped up,
  **no text-to-speech or AI voice-over**, not recorded on a phone, no music-with-captions instead of talking.
- Up to **3 partner prizes** (several tracks of one partner count as one). For each: how the partner's
  technology was used, plus feedback.
- Choice between "Finalist and Partner Prizes" (live session: 4 minutes demo + 3 minutes Q&A) and
  "Partner Prizes Only".
- The repository must be public and remain public; version control must show progress (large single
  commits or missing history can disqualify). Source: project page rules and the details page.

## Tracks and pre-existing work

Sources: <https://ethglobal.com/rules> ("Rules on Pre-existing Work"), the details page, the start page.

- **Classic ("From Scratch")**: all project work starts after kick-off; prior project-specific code,
  designs or assets are not allowed, except public libraries and starter kits. Using pre-existing
  project-specific work outside an approved Continuity track makes a submission ineligible for partner
  prizes and the Finalist category.
- **Continuity ("Extend Open Source" / "Ship a Feature")**: building on an existing codebase is allowed.
  The submission must clearly document what existed before and must include substantive new features
  built during the event. All new parts must remain open source. Eligibility for specific partner prizes
  "may vary — check the event and partner rules".
- In all cases pre-existing work must be disclosed in writing to the ETHGlobal team and in the submission
  (repo history, video, description). Undisclosed pre-existing work can lead to disqualification.
- "You will only be eligible for the prizes from the track you select" (dashboard text). Which prizes
  belong to which track is **unverified**.

**This project builds on existing work, so it belongs on the Continuity track.**

## AI tools

Source: the details page, "Use of AI Tools".

- Allowed, with attribution: document where and how AI tools were used (which parts, files, assets).
- AI should assist, not create the entire project.
- Spec-driven development is permitted, and then **all spec files, prompts and planning artifacts must be
  in the submission repository**. They go under `specs/`.

## Judging criteria

Technicality, Originality, Practicality, Usability (UI/UX/DX), WOW factor. Source: the details page.

## Teams

Up to 5 people; solo is allowed. Source: the start page.

## Partner prizes (read on the partner pages: ENS; ParticleCS and Tachi from the index and other sources)

Index: <https://ethglobal.com/events/agenticmarkets/prizes> — Finalist (top 10 teams), Hedera $15,000,
Uniswap Foundation $5,000, ENS $5,000, Tachi $1,750, ParticleCS $1,750.

| Partner | Prize | Fit with this project | Needs |
|---|---|---|---|
| ParticleCS (Bloxchain Protocol) | Best Governed Agentic App, $1,750 | Close: "who may act, which contracts and actions are allowed" is the bounded-spending-authority half of this project | Latest `@bloxchain/contracts` + `@bloxchain/sdk` on a supported network, one governed Account, public repo with setup/architecture/tx links, video showing one allowed and one rejected action on-chain, root `FEEDBACK.md` + their feedback form |
| Tachi | Best Agentic App on Bitcoin, $1,750 | Their first example is x402 agent-to-agent payments with spending limits and receipts | A contract deployed with Tachi on Bitcoin Signet and a working end-to-end flow there |
| ENS | Best Integration of AI Agents with ENSv2, $5,000 (2,000 / 1,500 / 1,000 / 500) | Core since the witness work: the worker is found by its ENS name, the endpoint record decides where the requester connects and the address record which key must sign before anything is paid | Read on 2026-12-04: ENS must improve the agent's identity or discoverability (not cosmetic); names registered on Sepolia or Mainnet and resolving; no hard-coded values; a link to a working live demo (a video alone does not qualify). Done: `subetha-agents.eth` and `research.subetha-agents.eth` registered on Sepolia through ENSv2 (`specs/ens-registration.md`), resolved per hire (recorded hires: `evidence/witness-hire-20261204T1801Z.md` on the live `/hire` page, `evidence/witness-t7-20261204T174746Z.md` with the toolkit); live demo <https://demo.subethalabs.com/hire>; write-up in `docs/SUBMISSION.md` |
| Hedera, Uniswap Foundation | — | Not a natural fit | **Unverified today** |

Whether Continuity-track projects are eligible for each partner prize is **unverified**.

## Submission checklist

- [ ] Track selected on the dashboard (Continuity)
- [ ] Pre-existing work disclosed in writing to ETHGlobal (the disclosure below is ready to paste; the README and `docs/SUBMISSION.md` carry it)
- [x] This repository public, with commit history across the event (<https://github.com/subetha-labs/subetha-proof-of-call>)
- [x] Router changes made during the event public (pull requests #232, #233, #234 and #235, merged; linked below)
- [x] Pre-existing zkTLS source published during the event and disclosed as pre-existing (Router pull request #236, merged)
- [x] ENS name registered and resolving on Sepolia (ENSv2): `subetha-agents.eth`, `research.subetha-agents.eth` (`specs/ens-registration.md`)
- [x] Public witness live: <https://witness.subethalabs.com/v1/witness>; first real remote ENS hire recorded (`evidence/witness-t7-20261204T174746Z.md`)
- [x] Walletless `/hire` live on the public demo and completing hires: <https://demo.subethalabs.com/hire> (two public hires recorded, each call verified: `evidence/witness-hire-20261204T1801Z.md`)
- [x] `specs/` contains the requirements, designs, tasks, prompts and review records, with the review loop indexed in `specs/reviews/README.md`
- [x] `docs/AI-USAGE.md` complete (tools, how they were used, the author's decisions, which parts)
- [x] README: run instructions, the public live demo, transaction links in `evidence/`
- [x] Public live demo an outside judge can operate without a wallet: <https://demo.subethalabs.com> (operated end to end by a blind outside tester)
- [ ] Demo video, 2–4 minutes, human voice, ≥ 720p
- [ ] Up to 3 partner prizes chosen, with the per-partner write-up and any required `FEEDBACK.md` (the ENS write-up and feedback are ready in `docs/SUBMISSION.md`)
- [ ] Submitted before 2026-12-06 17:00 UTC

## Pre-existing work disclosure (commit references filled from the local repositories on 2026-12-04)

This project extends existing work by the same author. Of that work, the SubEtha Router is open source
(MIT, public repository); the zkTLS lab and the SubEtha protocol are in private repositories, and the source of
the lab's `delivery` binary was published unchanged in the Router repository during the event (see below). Everything
built during the event is public and MIT-licensed: this repository and the Router pull requests listed below.

**Existed before the hackathon (not built during the event):**

- **SubEtha Router** — a service that lets an agent pay for an API with the payment rail it holds while the
  provider receives the rail it accepts (x402 and MPP, several testnets), including its static routes,
  dynamic upstream URLs, the standard x402 entry for zUSDC, and the zkTLS "private purchase" in which the
  Router issues a payment credential and its Verifier witnesses the TLS session. The Verifier sees the request,
  including that payment header, the status line and the receipt header.
  <!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence -->
  Repository: `subetha-labs/subetha-router`, everything up to and including commit `5b0aef4`
  (2026-11-29 16:46 UTC, a merge on the main line four days before hacking started on 2026-12-03 17:00 UTC,
  and the base of the hackathon branch named below).
  The testnet run in `evidence/` used an unchanged checkout at `66d1877` (2026-11-27), an ancestor of
  `5b0aef4`.
- **zkTLS lab binary** (`subetha-zktls-router`) — the TLSNotary-based prover/verifier and circuits the
  Router's private purchase uses. Version: lab `main` at commit `2e51fbb` (2026-10-26; proxy-TLS mode in the
  `delivery` binary); the built binary's sha256 begins `610c7bca…`, as recorded in the requirements
  (`specs/proof-of-call-requirements.ja.md`). The binary used for the recorded demo runs was hashed on
  2026-12-04: sha256 `610c7bca5b3154ab86da721f18ed3dd5b1cc0d297da96996d8530c8b2a50e15f`.
  **Published during the event, as pre-existing work:** the source of this binary was copied, unchanged, into the
  public MIT Router repository under `zktls/` by pull request subetha-labs/subetha-router#236 (merged 2026-12-04
  16:24 UTC), so that judges and users can build the binary themselves. The import carries only layout and build
  changes (dependency paths, build and fetch scripts, licence notices, circuits recompiled without local paths with
  identical bytecode); it is a fresh copy without the private history. It is **not** new work for the hackathon; the
  record is `docs/zktls-public-import.md` in the Router repository. A binary built from that layout has sha256
  `fb330265…c92e` (it differs from `610c7bca…` only by embedded build paths); the requester in the recorded remote
  hire used such a build.
- **SubEtha protocol** — the Coordinator, the settle facilitator and zUSDC on testnets.

**Built during the hackathon:**

- In the Router repository, branch `task/credential-handover`, based on `5b0aef4`; its first commit is
  `bac1314` (2026-12-03 19:41 UTC, after hacking started) and its head `ed3136c`. Merged into `main` as
  pull request subetha-labs/subetha-router#232, followed by #233 (enabling the entry on the hosted Router)
  and #234 (the deployment record), all merged on 2026-12-04.
  What it adds: a new
  entry where a standard x402 client pays the Router in USDC or zUSDC and receives an upstream payment
  credential instead of the upstream response, with its requirements, design, tasks and tests.
  Status: implemented, independently reviewed and live. Four review rounds on the code (findings applied
  except one declined with its reason; the last round approved with no findings) and one on the hosted
  enabling change (one must-fix and one should-fix, both addressed); records in
  `specs/router-credential-handover/reviews/`. Run on Base Sepolia with the unmodified `@x402/fetch`
  client in both assets (`evidence/testnet-20261204-handover.json`): USDC on a local Router, zUSDC on the
  hosted Router. The hosted Router `https://router.subethalabs.com` has served the entry for zUSDC since
  2026-12-04 05:03 UTC (image `b-683f970`); its description is at
  <https://router.subethalabs.com/x402/v1/handover>. It is a separate entry from the
  Proof of Call flow below, which uses the zkTLS purchase to verify that the API was used.
- In the Router repository, the **witness facts read** (task T3b of the witness design): branch
  `task/witness-facts`, pull request subetha-labs/subetha-router#235, opened and merged on 2026-12-04 (merged 16:18
  UTC). It records the inbound payer of a private purchase on its settle row and adds a loopback-only listener, off
  unless configured, that returns a purchase's facts (and its final order while it awaits its session) to the witness
  gateway after the Router's own ownership check. The public routes are unchanged. Independent review: request
  changes (one must, fixed by moving the route to its own listener), then approve. Requirements, design and review
  record: `docs/witness-facts.md` in the Router repository. The witness Router on the demo host runs Router `9f111c3`.
- **ENS names** on Sepolia through ENSv2, registered on 2026-12-04 (about 15:46 UTC): `subetha-agents.eth` and the
  worker subname `research.subetha-agents.eth`, with their own resolver and subregistry proxies and ENSIP-26 records.
  Contracts and transactions: `specs/ens-registration.md`.
- In this repository, the **witness work** (2026-12-04 15:02 UTC, commit `3a5c68e`, to 17:56 UTC, `d144566`, and later
  commits on the same branch): the execution gateway, execution store, scheduler and TLS executor runner on the
  witness host (`witness/`, live at <https://witness.subethalabs.com>); the hireable worker service
  (`agents/worker-service/`) and its ENS identity (resolution at a pinned block, pinned and guarded HTTPS, acceptance
  and answer signatures, `packages/identity/`); the requester's witness transport, hire orchestrator and offline audit
  (`agents/requester/`); the requester toolkit `poc` (`packages/toolkit/`, with the vendored MIT Router client in
  `packages/router-client/`); and the walletless `/hire` page on the live demo (`live/`). Requirements, design, tasks
  and every review record: `specs/witness-*.md`, `specs/reviews/witness-*.md`.
- In this repository, all of it except the vendored Router client in `packages/router-client` (pre-existing MIT Router
  code copied with attribution and its source commit): first commit `6f11966` (2026-12-03 21:54 UTC), and `5c7919a` at the time
  this section was filled (2026-12-03 22:34 UTC); later commits are in the public history.
  The head commit is the repository head at submission (`2a04270` was the head before the commit that
  wrote this line).
  Contents: the agent-hires-agent Proof of Call flow built on the Router's pre-existing zkTLS private
  purchase (mandate and policy check before payment, task-bound order id, budget ledger, the split of the
  single-party purchase into a requester process and a worker process, the verdict); agent mode, in which a
  worker model chooses among the mandated APIs, with quote matching against the proven responses; the
  requester MCP server that lets your own agent set a mandate and hire a subagent; the MCP worker endpoint;
  the public live demo service at <https://demo.subethalabs.com> and its hosting (a dedicated testnet
  instance with its own keys, Router and zkTLS binary built for Linux); the landing page and the pinned
  recorded runs (`showcase/`); the reports; the testnet evidence (`evidence/`); the specs and review records
  (`specs/`); and the documentation.

Link: Router <https://github.com/subetha-labs/subetha-router> (public; the `delivery` source is in its `zktls/`).
The zkTLS lab (`subetha-labs/subetha-zktls-router`, with its history) and the SubEtha protocol
(`subetha-labs/subetha-protocol`) are private repositories and cannot be opened from outside.

Judges should evaluate only the second list.
