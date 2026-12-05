**Superseded by the fifth draft, [VIDEO-SCRIPT-v5.draft.md](VIDEO-SCRIPT-v5.draft.md) (2026-12-05). Kept unchanged below for reference.**

# Demo video, fourth draft: an ENS-named worker, SubEtha's witness, the requester's own audit

Status: **draft, not approved.** Written 2026-12-05 from the development session's brief and the records on
`task/witness-integration` (PR #7). The owner records the voice later; nothing here has been recorded. The third draft
([VIDEO-SCRIPT-agent-mode.draft.md](VIDEO-SCRIPT-agent-mode.draft.md)) stays recordable as a fallback until this one is
approved and rehearsed.

Story in one line: *Your agent hires another agent found by its ENS name, gives it a budget and the paid APIs it may
use, then audits its own record: which calls it paid, which SubEtha's zkTLS witness saw, which quoted values match
those responses.*

Two cuts:

- **Cut D** (if `poc serve` and the nested hire land by 2026-12-06 04:00 JST): scenes S1–S11 below, about 3:30.
- **Cut A** (without D): the same scenes minus D1 and D2, with E3's first sentence replaced (see the scene). About 3:00.

The lines to read are in [video/NARRATION-v3.md](video/NARRATION-v3.md) (build.py format, the same text as this table).

## Sources of every fact said or shown

| Fact | Source |
|---|---|
| `research.subetha-agents.eth` resolves on Sepolia; address record `0x3b20…9Bb3` is the worker's signer; `agent-endpoint[mcp]` = `https://witness.subethalabs.com/worker/mcp`; read at one pinned block | `evidence/witness-t7-20261204T174746Z.md` (ENS snapshot), `specs/ens-registration.md` |
| The worker signs its acceptance with that key before anything is paid; an invalid signature fails the task `worker_not_authenticated` with nothing paid | `packages/toolkit/README.md` (tool `task_status`), tests `tests/requester-remote/ens-hire.test.ts` — **not shown as a recorded run; the video says only what the design requires** |
| Remote hire from the laptop: 2 of 2 calls verified, 5 of 5 quotes matched, `audit_task` 0 disagreements, 0.013 of 0.03 spent, about 24 s, transaction links | `evidence/witness-t7-20261204T174746Z.md` (scripted tool calls, not yet a Claude Code take) |
| `/hire`: hired worker 6 of 6 quotes matched; the labelled no-call worker hands in the same answer word for word and matches 0 of 6, nothing paid | `evidence/witness-hire-20261204T1801Z.md`, live at `https://demo.subethalabs.com/hire/155cf60c4d34e70a4af7dfa7` (checked 2026-12-05, HTTP 200) |
| SubEtha runs the witness (gateway, executor, Router, Verifier); its executor sees request and response in plaintext; the requester trusts SubEtha as witness and, in proxy mode, the network path to the provider | same two evidence files ("What this record does not show"), `docs/SUBMISSION.md` "Limits, stated plainly" |
| `poc serve`, closing the commander session, the nested hire of `worker-01.subetha-agents.eth` | **not built yet** (variant D). Lines D1, D2 are placeholders; every number in them comes from the recorded take or the scene is cut |

## Scenes

Times are planned, at about 1.95 words per second with 2 s between scenes. Clip names refer to the shot list below.

| ID | Time (cut D) | Clip | On screen | Line |
|---|---|---|---|---|
| S1 | 0:00–0:14 | H1 | `/hire/155cf60c…`: the hired worker's card and the no-call worker's card side by side, same answer; 6 of 6 vs 0 of 6 | These two agents handed in the same answer. Only one of them made the paid API calls behind it. The answer alone cannot tell you which. |
| S2 | 0:14–0:30 | card S2 | Title card: the one-line story, 3 points (ENS name · mandate · own record) | Proof of Call lets your agent hire another agent by its ENS name, give it a budget and the paid APIs it may use, and then audit its own record of what happened. |
| E1 | 0:30–0:50 | C | Claude Code on the Mac: `resolve_worker research.subetha-agents.eth` → chain, block, address, MCP endpoint | My own agent, Claude Code, starts from a name: research dot subetha-agents dot eth. It reads the name's records on Sepolia at one block: the endpoint to connect to, and the address whose key must sign for this agent. |
| E2 | 0:50–1:10 | C | `create_mandate` summary; `hire_worker` → task id; `task_status` acceptance `valid` | It writes a mandate: two paid APIs, at most 0.03 test USDC, two calls, thirty minutes. Then it hires the worker. Before anything is paid, the worker must sign its acceptance with that key. |
| D1 | 1:10–1:25 | C, D | The Claude Code window is closed; the `poc serve` terminal keeps logging requests checked and signed | Now I close my agent's session. The work goes on. A requester program on my Mac, not a language model, checks each request against the mandate and signs only what fits. |
| D2 | 1:25–1:42 | D | `poc serve` log: the worker asks to hire `worker-01.subetha-agents.eth`; resolved by ENS; parent and child budgets checked; signed | The worker asks to hire a worker of its own. The requester resolves that name too and checks both budgets before it signs anything. |
| E3 | 1:42–2:07 | C, B | Cut D: Claude Code reopened; cut A: the same session, still open, after `task_status` shows `done`. Then `get_result` (paid calls, `verified`, quotes `backed`, spent), one Basescan transaction, `audit_task` → 0 disagreements | When I come back, my agent reads its own record. Every paid call has its on-chain payment, and each zkTLS proof was verified on my own machine. Every quoted value matches a verified response. The audit re-derives it all from saved evidence: no disagreements. |
| S6 | 2:07–2:19 | R | Task report: one quote highlighted next to the response field it matches | This quoted value matches a whole value in the verified response. It doesn't tell you how the agent reasoned. |
| S9 | 2:19–2:42 | card S9 | Title card: what is checked, what is trusted (3 points) | This checks calls and quoted values, not whether an answer is true. SubEtha runs the witness and sees each call in plaintext; you trust it, and in proxy mode the network path to the provider. The ENS signature shows which key signed, not who runs the agent. |
| S10 | 2:42–3:02 | card S10 | Existed before / built in the hackathon | I'm the founder of SubEtha. The Router and its zkTLS existed before. During the hackathon I built the mandate and ledger, the witness gateway, the ENS-named worker, the requester toolkit and the audit. |
| S11 | 3:02–3:25 | P | `/hire` start screen: type the name, Resolve, the records appear | Try it at demo dot subethalabs dot com slash hire. No wallet needed: resolve the name, choose the APIs, hire it. Or give your own agent the toolkit. Hire out the work, and keep your own record of what you paid for. |

**Cut A** (no D): drop D1 and D2. Clip C never closes or reopens Claude Code: the session stays open until
`task_status` shows `done` (the wait is cut, not sped up). E3's first sentence becomes "When the worker is done, my
agent reads its own record." Everything from E3 on moves up by about 32 s (end about 3:00).

Word count: cut D 372 words, cut A 318 words. The times in the table are planned; cut D runs to about 3:30 at 1.95
words per second with 2 s pauses, inside the 4-minute limit. If it runs long, S2 is the first line to shorten.

## Not to be said (carried over and new)

- "trustless", "proves the answer is correct", "proves the worker is honest", "verified identity". SubEtha is the
  trusted witness and sees plaintext; say so once (S9), not on every scene.
- That a quote "came from" the API. Say it *matches a whole value in a verified response*.
- That the requester **agent** (the language model) receives the decrypted response. The requester *program* verifies
  the proof and decrypts its own copy; the narration says "verified on my own machine" and nothing about decryption.
- That the ENS name proves who operates the worker. It proves only which key signed the acceptance and the answer.
- "Same answer" for anything other than the `/hire` contrast pair (S1), where the no-call worker hands in the hired
  worker's answer word for word by construction.
- delegate / delegation. Use hire, requester, worker, mandate.
- A wrong-key refusal as something the video shows: no recorded run exists. E2 states the rule only.
- Any D numbers (counts, amounts, budgets) before the D take exists.

## Shot list

| Clip | What | Where | Pays? | Screen care |
|---|---|---|---|---|
| H1 | Recorded hire 1 page, scroll from the hired card to the no-call card | `https://demo.subethalabs.com/hire/155cf60c4d34e70a4af7dfa7` (public, already paid on 2026-12-04) | no | stop the scroll above the disclosures section that follows the comparison (it negates terms the video does not say, such as "trustless"); crop it out if it enters the frame |
| C | Claude Code with the `poc mcp` server on the owner's M1 Mac: resolve → mandate → hire → status (→ close / reopen in cut D) → get_result → audit_task | the owner's terminal | yes: one hire, at most 2 calls, at most 0.03 (T7 spent 0.013) | tool results collapsed except the ones the narration reads; no data-dir paths (`/Users/…`), and in particular never expand `get_result`'s `reportFileAbsolute`; ask the agent to show only the relative `reportFile`; never `cat` the key or Router access file |
| D | `poc serve` terminal log (cut D only) | the owner's Mac | inside clip C's mandate, plus the nested worker's budget as built | log lines only; check it prints no keys, tokens or home paths before recording |
| B | One Basescan transaction page from `get_result` (requester → Router) | `https://sepolia.basescan.org/tx/…` | no | none |
| R | The toolkit's task report for clip C's task, one quote and its matched field | local HTML | no | record the page content only or crop the address bar (home path) |
| P | `/hire` start: type `research.subetha-agents.eth`, Resolve, the records card | `https://demo.subethalabs.com/hire` | no (resolve is free; do not press Hire on camera unless the owner chooses to spend one sponsored hire) | none |
| Cards | S2, S9, S10 title cards (S10 needs new points; S2 and S9 are new) | `demo/video/cards.html` | no | — |

## Before this can be recorded

1. Owner approves the direction and the cut (D or A) after the D decision at 2026-12-06 04:00 JST.
2. A Claude Code rehearsal of clip C (T7 was scripted tool calls, not a model). Write the payment scope before it:
   Base Sepolia test USDC, the witness Router, at most 2 paid calls per take. Check E1–E3 against that take.
3. Cut D: a rehearsal of D, then fill D1/D2 from it, then an independent review of the changed lines.
4. New cards S2, S9, updated S10; re-render.
5. The fresh-eye check (as in the third draft): someone who does not know the project says what the marks guarantee.
