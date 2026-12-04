# Demo video script, second draft: "Same answer. Different evidence." (planned 3:05; limit 2:00–4:00)

Status: a proposal that replaces the first agent-mode draft. It follows the demo concept on the branch `demo-polish` (`specs/demo-concept.md`, section 6), which the owner has not approved yet. The first screen it opens on is a prototype on that branch, agent mode is on the branch `agent-mode`, and neither is on `main` or on the public machine. No recording command is fixed here and nothing in this draft has been rehearsed. The script for `main` as it is today is [VIDEO-SCRIPT.md](VIDEO-SCRIPT.md).

The production method does not change: silent screen recordings in real time, the author's own voice recorded separately, waits cut and never sped up, English subtitles. Each cut of a wait carries a visible "waiting omitted" note.

## The idea

The video opens on the product, not on a slide: two workers returned the same answer, and only the evidence tells them apart. By 0:25 the viewer's own agent is being connected. The single slide is the disclosure of what existed before the event.

## Scenes

Criteria: T = Technicality, O = Originality, P = Practicality, U = Usability, W = WOW.

| # | Time | Screen | Say | Helps |
|---|---|---|---|---|
| S1 | 0:00–0:10 | The first screen: "Your agent says it checked. Did it?", two answer cards with the same text; "Reveal the evidence" is pressed; "Controlled demonstration" stays visible | "These two workers returned the same answer, but only one supplied evidence of the API call it was paid to make. You cannot tell from the answer." | W, O |
| S2 | 0:10–0:25 | The two evidence panels: `Payment recorded` on both, `Call verified` on one, `Call not verified` on the other | "Proof of Call lets the requester check paid API calls without relying on the worker's report. A missing proof leaves the call unverified, even though the payment already happened." | O, P |
| S3 | 0:25–0:40 | "Connect your agent": the one MCP command, then Claude Code connected | "Your own agent can be the worker. One MCP connection, a test budget on our side, and it never gets the requester's keys." | U |
| S4 | 0:40–0:58 | The task, the allowed APIs and the cap | "The requester names the APIs and the budget. The agent chooses its calls; the requester approves and pays for each one." | P, T |
| S5 | 0:58–1:15 | The agent's ETH and SOL tool calls, with "waiting omitted" at each cut | "Each approved call runs under the Router's zkTLS Verifier, and the requester decrypts the proven response itself." | T |
| S6 | 1:15–1:38 | The task report: the answer; one quoted value is selected; its JSON path and its call appear | "This quoted value is a whole value of that verified response. The comparison the agent makes with it is still its own reasoning." | T, W |
| S7 | 1:38–1:56 | The requester's record of paid calls; one transaction opened on BaseScan | "The list of paid calls comes from the requester's ledger, including a call the worker leaves out of its answer." | T, P |
| S8 | 1:56–2:10 | The agent is asked for an API outside the mandate: `Refused before payment` | "Now I ask it for an API outside the mandate. The requester refuses before signing anything." | P, W |
| S9 | 2:10–2:28 | The three marks (`Call verified`, `Quote matched`, `Not checked`); the sentence that is false on purpose; the trust line | "This checks calls and quoted values, not whether an answer is true, and the requester trusts the Router as its witness." | T |
| S10 | 2:28–2:45 | Card: what existed, what was built | "I'm the founder of SubEtha. The Router and its zkTLS existed before. I built the mandate, the requester's ledger, the task reports, the MCP entry and the Router's credential handover during the hackathon." | O (and the Continuity disclosure) |
| S11 | 2:45–3:05 | The public page: a recorded run, a fresh call, the connect command; end on "Receipts for paid API calls." | "Inspect a recorded run, run a fresh testnet call, or connect your own agent. Hire out the work and keep your own record of what you paid for." | U, P |

258 words: close to 2 minutes 15 seconds of speech at the author's reading pace, so the eleven scenes fit 3:05 with room for the screen to be read.

Differences from the concept's beat sheet: the self-introduction ("I'm the founder of SubEtha") is added to S10, where it takes two seconds. Scene numbers are added for the recording steps and the assembly script.

## Wording that is fixed

In the product (the narration follows these, not the other way round):

- Task heading: "All N submitted quotes matched proven API responses".
- Single-call heading: "Verified: the API named in the mandate was called in a session the Router's Verifier witnessed".
- The three marks: `Call verified`, `Quote matched`, `Not checked`.

Not to be said, on screen or in the voice:

- That an answer is correct, or proven. That a claim is proven.
- "No proof, so the work is not accepted", or anything that suggests escrow, a refund or holding back the worker's pay. Say: "The call remains unverified." The payment to the Router happens before the call and stays spent.
- "Which one is lying", "honest", "liar".
- "Live" or "public" for anything that does not answer at its public address on the day of recording.

## Screen recordings this needs

| Clip | Scenes | Paid? |
|---|---|---|
| The first screen and its reveal | S1, S2 | no: recorded testnet runs |
| Claude Code connected over MCP, one task from start to verdict, with the out-of-mandate request | S3, S4, S5, S8 | 2 paid calls, 0.022 test USDC per take (measured twice by the session that built it: 52–53 s in all on the local machine) |
| The task report of that same run, one value selected, the record of paid calls, one transaction | S6, S7 | no |
| The three marks and the pinned example with the false sentence | S9 | no |
| The public page | S11 | no, unless a fresh call is shown |

The run of S3–S5 and S8 and the report of S6–S7 are the same task; scenes S5 and S8 come from one recording and are placed in script order (the request outside the mandate is the first thing the agent does in the tested prompt, so S8 is cut from the start of that recording and shown after S7; if that reordering is not wanted, S8 moves between S4 and S5).

## Before this can be recorded

1. The owner approves the direction.
2. Agent mode and the new first screen are on `main`, and the session that builds them sends the final commands, the prompt and the addresses.
3. A fresh-eye check of the first 30 seconds: someone who does not know the project is asked what the mark promises. "That the API call happened and was witnessed" passes; "that the answer is correct" means the screen changes first.
4. One rehearsal with the final screens, recorded in `video/REHEARSAL.md`.
5. `video/NARRATION.md`, `video/RECORDING.ja.md`, the card for S10 and the scene list in `video/build.py` are rewritten for these eleven scenes. They still describe the current script.

## Cards

Only S10 is a card. `video/cards/M4.png` is close to it and will be revised to list what the narration lists (the mandate, the requester's ledger, the task reports, the MCP entry, the Router's credential handover). The other cards of both earlier outlines are not used by this draft.
