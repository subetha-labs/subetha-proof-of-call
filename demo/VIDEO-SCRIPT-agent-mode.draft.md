# Demo video script, third draft: your agent hires a subagent (planned 3:07; limit 2:00–4:00)

Status: the direction is approved by the owner (2026-12-04): the main part is the owner's own agent as the requester, hiring a subagent within a budget and a set of allowed APIs, and seeing the difference from a subagent that does not call. The opening and the end use the public demo at `https://demo.subethalabs.com` (`main` at `b28f5fd`, live). The main part runs on the local demo Router. Lines R1–R4 follow rehearsal take 1 and must be checked against the recorded take; R4 is not rehearsed yet (see [video/REHEARSAL.md](video/REHEARSAL.md)). The lines to read are in [video/NARRATION-v2.md](video/NARRATION-v2.md). The script for the two-terminal walkthrough, kept as a fallback, is [VIDEO-SCRIPT.md](VIDEO-SCRIPT.md).

The production method does not change: silent screen recordings in real time, the author's own voice recorded separately, waits cut and never sped up, English subtitles. Each cut of a wait carries a visible "waiting omitted" note.

## Scenes

Criteria: T = Technicality, O = Originality, P = Practicality, U = Usability, W = WOW.

| # | Time | Screen | Say | Helps |
|---|---|---|---|---|
| S1 | 0:00–0:15 | Public `/`: "Your agent says it checked. Did it?", Worker A and Worker B with the same answer; "Reveal the evidence" is pressed; "Controlled demonstration" stays visible | "These two workers returned the same answer, but only one supplied evidence of the paid API call it was asked to make. You cannot tell from the answer." | W, O |
| S2 | 0:15–0:31 | The two evidence panels: `Payment recorded` on both, `Call verified` on one, `Call not verified` on the other | "Proof of Call lets the requester check paid API calls without relying on the worker's report. A missing proof leaves the call unverified, even though the payment already happened." | O, P |
| R1 | 0:31–0:51 | Claude Code (the owner's agent) with the requester tools; the prompt; `list_providers`, then `create_mandate` (ETH and SOL snapshots, 0.012 per call, 0.03 in total, 3 calls, 15 minutes) | "Now the main part. My own agent is the requester. It reads the list of paid APIs and writes a mandate: only the ETH and SOL APIs, at most 0.03 test USDC, at most three calls." | P, U |
| R2 | 0:51–1:12 | `hire_subagent` (kind `claude-subagent`), then `task_status` while it works ("waiting omitted") | "Then it hires a subagent. The subagent is a separate process with no key and no Router login. It can only ask for paid calls inside the mandate, and each call runs under the Router's zkTLS Verifier." | T, O |
| R3 | 1:12–1:33 | `get_result`, and the agent's summary: the answer shown as untrusted, two paid calls verified, quotes matched, 0.022 of 0.03 spent, the sentences that were not checked | "Back come two things: the subagent's answer, which my agent treats as untrusted, and the requester's own record. Two paid calls, both verified. Every quoted value matched. 0.022 spent of 0.03." | T, W |
| R4 | 1:33–1:53 | `hire_subagent` (kind `cheating`), same mandate and task; its result next to the first one | "Now the same mandate and the same task, for a subagent that answers without calling anything. It still says it checked the APIs, and it gives prices. The record shows no paid call, no matched quote, and nothing spent." | O, W |
| S6 | 1:53–2:08 | The task report of the first subagent: one quoted value with the field and the call it came from; the two payments of that call | "This quoted value is a whole value of that verified response. The comparison the agent makes with it is still its own reasoning." | T, W |
| S9 | 2:08–2:22 | Public `/`: the three marks (`Call verified`, `Quote matched`, `Not checked`); the example 1569.7 with its note; the trust line | "This checks calls and quoted values, not whether an answer is true, and the requester trusts the Router as its witness." | T |
| S10 | 2:22–2:41 | Card `video/cards/S10.png` | "I'm the founder of SubEtha. The Router and its zkTLS existed before. I built the mandate, the requester's ledger, the task reports, the MCP entry and the Router's credential handover during the hackathon." | O (and the Continuity disclosure) |
| S11 | 2:41–3:07 | Public `/run`: "Ask to be paid for a different API", Run, refused before any payment (free, no transaction); then "Connect your agent"; end on "Receipts for paid API calls." | "Try it yourself at demo dot subethalabs dot com. Run a fresh call, like this request for an API outside the mandate: refused before anything is signed. Or connect your own agent. Hire out the work, and keep your own record of what you paid for." | U, P, W |

323 words: close to 2 minutes 45 seconds of speech at the author's reading pace (about 1.95 words per second); the scene times above give each line its own length plus a short pause. If the recorded voice runs past 3:45, cut the second sentence of S2 first, then the last sentence of S11.

## Wording that is fixed

In the product (the narration follows these):

- Task heading: "All N submitted quotes matched proven API responses".
- Single-call heading: "Verified: the API named in the mandate was called in a session the Router's Verifier witnessed".
- The three marks: `Call verified`, `Quote matched`, `Not checked`.

May be said: the requester sets the budget and the allowed APIs, and the subagent can only ask for paid calls inside them; a request outside the mandate is refused before payment; which calls were verified and what was spent come from the requester's ledger, not from the subagent; with the same answer, a subagent that made no call has no evidence.

Not to be said, on screen or in the voice:

- That an answer is correct, or proven.
- That the subagent cannot touch the requester's files. It runs as the same operating-system user; what is kept apart are the keys in the environment and the actions the model can take.
- That an outside agent service's own execution can be verified. The subagent shown runs on the same machine.
- "No proof, so the work is not accepted", or anything that suggests escrow, a refund or withheld pay. Say: "The call remains unverified."
- "Which one is lying", "honest", "liar".

The requester's agent and the model subagent run on the same machine under the same Claude login (stated in `specs/requester-agent.md`). The video does not suggest otherwise.

## Screen recordings this needs

| Clip | Scenes | Where | Paid? |
|---|---|---|---|
| Public first screen, reveal, the three marks and 1569.7 | S1, S2, S9 | `https://demo.subethalabs.com/` | no: recorded runs |
| Claude Code as the requester, one session | R1–R4 | this Mac, local demo Router | 2 paid calls, 0.022 test USDC; the cheating subagent spends nothing |
| The task report of the first subagent | S6 | this Mac (the report file of the same session) | no |
| Public `/run`: the refused request; "Connect your agent" | S11 | `https://demo.subethalabs.com/run` | no: the refusal costs nothing and does not count toward the hourly paid limit |

The steps are in `video/RECORDING.ja.md`, section "第 3 稿".

## Before this can be recorded

1. The requester's ceiling for a take must leave room for two hires of 0.03 (60000 atomic). Rehearsal take 1 used 30000 and the second hire was refused. Raising it waits for the owner.
2. Rehearsal take 2 with both hires, recorded in `video/REHEARSAL.md`; lines R1–R4 checked against it.
3. The fresh-eye check of the first 30 seconds (steps in `video/RECORDING.ja.md`).

## Cards

Only S10 is a card: `video/cards/S10.png`. The assembly script reads the scenes from the narration sheet: `VIDEO_NARRATION=NARRATION-v2.md`.
