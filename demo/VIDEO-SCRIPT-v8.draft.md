# Demo video, eighth draft: SubEtha first, then what this hackathon built

Status: **draft, not approved; nothing recorded.** Written 2026-12-06 from the owner's request: open with what
SubEtha makes possible (payments with no direct on-chain link between payer and API, payments across chains and
payment methods, and now agents hiring agents to use x402 with each call checked), the world that opens, the line
"SubEtha is here to end the dawn of the agentic economy", and then introduce what was built in this hackathon.

Based on the seventh draft ([VIDEO-SCRIPT-v7.draft.md](VIDEO-SCRIPT-v7.draft.md), PR #13). **The demo block
(D1, D2, D3, D4, R1, X1, E1), its pictures, the split screen, the production notes and the claim/source matrix rows
9–32 and 38–40 are the seventh draft's and are not repeated here.** This file lists only what changes.

The lines to read are in [video/NARRATION-v8.md](video/NARRATION-v8.md). **394 words, 12 scenes, about 3:44** at
1.95 words per second with 2 s between scenes (202.1 s of speech + 22 s). The scene times below are planned and
round to the second. Hard limit 4:00.

## What changes against the seventh draft

| Seventh draft | Eighth draft | Why |
|---|---|---|
| S1 (product on screen: what it is), S2 (founder, why now: 100M x402 transactions), S3 (the plan) | **O1** (founder; the limits SubEtha is taking off agent payments, each with its status on the card; what is new), **O2** (the world it opens; the identity line), **P1** (the seventh draft's S1, on the same product clip) | The owner's opening. S2's statistic and S3's plan card are dropped to stay under 4:00 |
| D3 "also by ENS name" | "by ENS name" | the seventh draft's cut list, step 2 |
| D4 "About forty seconds, end to end." | "About forty seconds." | cut list, step 1 |
| E1 "ENS does real work here. Each worker …" | "Each worker …" | cut list, step 3 |
| B1 "The Router and its proof method existed before." | "The zkTLS proof method existed before." | O1 already introduces the Router's cross-rail payments as already built; the zkTLS method still has to be named as pre-existing (Continuity track) |
| C1 "Agents hiring agents will need proof, not promises. Proof of Call: …" "Try it today on testnet …" | "Proof of Call: …" "Try it on testnet …" | O2 now carries the vision; cut list step 2 for "today" |

## Scenes

| ID | Time | Picture | On screen | Line |
|---|---|---|---|---|
| O1 | 0:00–0:26 | card O1 | "Taking the limits off agent payments." Three columns, each with its status: **Before · prototype** "Not straight to the API" (the agent pays a one-time address, not the API's own; zERC20) · **Before · open source, testnets** "Across chains and methods" (pay on one chain with funds on another, over x402 or MPP; SubEtha Router) · **New in this hackathon · testnet** "Agents hire agents" (to use paid x402 APIs, and each paid call is checked; Proof of Call). Footer: "Prototype: amount and timing can still be correlated; the recipient can be visible at mint" | I'm the founder of SubEtha. We're taking the limits off agent payments: payments that don't go straight from the agent to the API, payments across chains and payment methods, and, new in this hackathon, agents that hire other agents to use paid x402 APIs and check each call they paid for. |
| O2 | 0:28–0:45 | card O2, labelled **Vision** | "A world where agents hire and pay each other on their own — and you can still check what was paid for." / "SubEtha: ending the dawn of the agentic economy." Footer: "Today: the requester pays for the API calls; paying the worker is not built yet" | That opens a world where agents hire and pay each other on their own, and you can still check what was paid for. SubEtha is here to end the dawn of the agentic economy. |
| P1 | 0:46–1:00 | clip F (the finished public nested hire 39ca), as the seventh draft's S1, with its two labels | as the seventh draft's S1 | This is Proof of Call. Today you take a hired agent's word that its paid calls happened. Here, a call is verified only when its proof checks out. |
| D1–E1 | 1:02–3:00 | as the seventh draft | as the seventh draft | NARRATION-v8.md (D3, D4, E1 shortened as above) |
| B1 | 3:02–3:22 | card V5 | as the seventh draft, with "the Router's private purchase" now "the Router's zkTLS purchase" | The zkTLS proof method existed before. New in this hackathon: the witness server on top, the requester, the ENS workers, and sub-hiring. Today SubEtha runs the witness and sees each call in plain text; independent witnesses are next. |
| C1 | 3:24–3:43 | card V6 | as the seventh draft | Proof of Call: hire an agent by its ENS name, pay with your own key, keep proof of every verified call. Try it on testnet, at demo dot subethalabs dot com slash hire, or from npm. Thank you. |

The real product is first on screen at about 0:46 (P1), not at 0:00 as in the seventh draft. If the owner wants the
product from the first second, O1 and O2 can be laid over a dimmed clip F instead of plain cards (build.py cannot
overlay today; an ffmpeg step like the split screen's, about 30 minutes).

## Claim / source matrix: the new rows

Kinds as in the seventh draft: fact, take-dependent, third-party, owner-attested, vision, framing.

| # | Sentence | Kind | Source, and the qualification that is not spoken |
|---|---|---|---|
| N1 | I'm the founder of SubEtha. | owner-attested | owner |
| N2a | We're taking the limits off agent payments: | framing | Present progressive on purpose: the first item is a prototype (N2b); the card gives each item's status |
| N2b | payments that don't go straight from the agent to the API, | **owner-attested** | `README.md` ("What existed before": SubEtha protocol — Coordinator, settle facilitator, zUSDC — pre-existing, **private repository**). The mechanism, from the owner's own design note on the SubEtha service model (not in this repository): the x402 `payTo` is a one-time burn address, and the provider's funds are minted later through a zERC20 proof, so the payer's transfer does not go to the provider's address. **Status per that note (§8): a local, non-production PoC; testnet and production payment acceptance, verify, settle and finalize are gated.** Hence the card's "prototype". **It does not mean anonymity or untraceability**: the recipient can be visible at mint, amount and timing can be correlated, the facilitator sees its own state and logs. Never "untraceable", "no on-chain link", "private" or "anonymous". **Nothing in this repository shows it running; a judge cannot check it from the submission** |
| N3 | payments across chains and payment methods, | fact | `README.md` ("SubEtha Router (cross-rail payments for agents over x402 and MPP)", pre-existing, open source); the Router's MCP description: Base Sepolia and Arc testnet USDC over x402, Solana devnet USDC over x402 or MPP, Tempo testnet pathUSD over MPP, paying a provider on one rail with funds held on another. Testnets only |
| N4 | and, new in this hackathon, agents that hire other agents to use paid x402 APIs and check each call they paid for. | fact | `README.md` (what is new); every paid call gets a verdict in the requester's own record (verified or not). Precisely: the worker asks, the requester pays (x402) and the witness makes the call (the seventh draft's row 19) |
| N5 | That opens a world where agents hire and pay each other on their own, and you can still check what was paid for. | vision | The speaker's view. "Pay each other": today the requester pays the APIs, not the worker (`README.md` "Not built": paying the worker) — said as the world that opens, not as today's product |
| N6 | SubEtha is here to end the dawn of the agentic economy. | vision | The owner's identity line |
| N7 | This is Proof of Call. Today you take a hired agent's word that its paid calls happened. Here, a call is verified only when its proof checks out. | framing / fact | The seventh draft's rows 1–4 |
| N8 | The zkTLS proof method existed before. | fact | `README.md` ("zkTLS delivery binary" and the Router's private purchase and Verifier: pre-existing) |

**Do not say** (added to the seventh draft's list): "untraceable", "can't be traced", "no on-chain link", "anonymous
payments", "private payments", "SubEtha already lets …" for N2b; "any chain", "every payment method" for N3; "agents
pay each other" as something the demo shows; "without the limits" (absolute).

## Open points for the owner

1. **N2b: its status and its evidence.** Your design note (§8) calls the zERC20 x402 flow a local, non-production
   PoC with testnet payments gated, while `docs/SUBMISSION.md` lists the SubEtha protocol as "on testnets". The card
   says "prototype" after the note. **If the flow now runs on a testnet, say so and the card label changes**; if there
   is a public page or transaction that shows it, link it in `README.md` before submission — otherwise a judge can
   only take the line on trust.
2. **The identity line.** "SubEtha is here to end the dawn of the agentic economy" is a literal rendering of
   「Agentic Economy の黎明期を終わらせる SubEtha」. "End the dawn" can read as "end the beginning" (intended) or as
   odd to a native ear. Alternatives with the same meaning: "SubEtha takes the agentic economy past its dawn." /
   "SubEtha is here to move the agentic economy past its early days." The card follows whichever is chosen.
3. **The "why now" statistic** (100M+ x402 transactions on Base) is dropped for time. It can return in O1 if another
   line goes (about 6 s).
4. Everything the seventh draft still needs before recording stays open (approval of lines and cards, the split
   screen decision, the interactive rehearsal, the event's own video rules).
