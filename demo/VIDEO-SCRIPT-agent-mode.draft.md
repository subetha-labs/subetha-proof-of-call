# Demo video script with agent mode — draft for the owner (planned 3:15; limit 2:00–4:00)

Status: a proposal. Agent mode is on the branch `agent-mode` and under review; its screens and wording will still change. No recording command is fixed here. The current script for `main` is [VIDEO-SCRIPT.md](VIDEO-SCRIPT.md) and stays valid until this one replaces it.

The production method does not change: silent screen recordings in real time, the author's own voice recorded separately, waits cut but nothing sped up, English subtitles.

## The idea

Agent mode becomes the main demo. A requester gives a worker LLM a task, a set of paid APIs it may use and a budget. The LLM decides which APIs to call. Every call is checked against the mandate, paid through the Router and made under the zkTLS Verifier. The requester ends with a task report: the answer, the quoted values matched against verified responses, and the history of paid calls from its own ledger.

The two-terminal walkthrough of the single call is dropped from the video. Its three outcomes still appear: the refusal inside the agent's run, the verified calls in the task report, and the unverified call as one short scene.

## Scenes

| # | Time | Screen | Say (draft) | Helps |
|---|---|---|---|---|
| C1 | 0:00–0:04 | Card: title | "This is SubEtha Proof of Call." | — |
| C2 | 0:04–0:21 | Card: the problem | "AI agents are starting to hire other agents. Today, that means handing over money and trusting a report. Which paid APIs did the worker really call? From the report alone, the hiring agent cannot tell." | O, P |
| C3 | 0:21–0:47 | Card: how it works (requester → Router and zkTLS Verifier → worker LLM → a set of paid APIs) | "I'm the founder of SubEtha, and I built Proof of Call for this hackathon. The requester writes a mandate: which paid APIs, and how much. The worker is an LLM. It chooses which APIs to call. Each call is paid through the SubEtha Router and made under its zkTLS Verifier. The requester's keys never go to the worker." | O, T |
| A1 | 0:47–1:02 | The agent's screen: the one line that connects it, then the task typed in | "Here is my own agent. One line connects it as a worker. The task: which moved more in twenty-four hours, ETH or SOL?" | U |
| A2 | 1:02–1:40 | The agent working: it asks for the ETH API, then the SOL API; a request for an API outside the mandate is refused; each paid call returns verified | "The mandate allows three paid APIs and a budget. The agent picks two of them. For every call, the requester checks the mandate, pays, and the call runs under the Verifier. Here it asks for an API outside the mandate. Refused, before any payment." | T, W |
| A3 | 1:40–2:20 | Browser: the task report. The answer; the list of quoted values, each with the call and the field it came from; the paid-call history with a verdict per call; then the two payments of one call on BaseScan | "This is the task report. The answer, in the agent's own words. Every value it quoted matches a verified API response: this price came from this field of this call. And the call history comes from the requester's own ledger, not from the agent. Two calls, both verified, with the payments on Base Sepolia." | T, U, W |
| L1 | 2:20–2:45 | Browser: the public live demo, `https://demo.subethalabs.com`. Choose "Return a report without calling the API", press Run, wait for the result (about 10 s): not verified | "And a worker that skips the API and just writes a report? You can try that yourself. This is the public demo: no wallet, no key, nothing to install. Not verified. No proof, so the work is not accepted." | U, P, W |
| C4 | 2:45–3:08 | Card: what existed, what was built | "The Router and its zkTLS Verifier existed before this hackathon. Everything between the agents, I built during the event: the mandate, the agent mode, the verdict, and this live demo." | O (and the Continuity disclosure) |
| C5 | 3:08–3:15 | Card: closing, with the address of the live demo | "Hire an agent. Name the APIs. Verify the calls. Thank you." | W |

About 330 words as drafted.

Scene L1 replaces the two scenes of the first outline (the unverified call, and "try it yourself"): the public demo went live on 2026-12-04 and shows the unverified call itself. The public page runs the three fixed scenarios of the single call; the agent mode is not on the public machine yet, so scene L1 does not say that it is. A verified run on the public machine takes about 80 s (measured by the session that deployed it), which is why L1 shows the 10-second scenario. The handover entry of the Router is no longer shown; it stays on card 4 only if the owner wants it there.

## What must not be said

- Not "the answer is proven correct" and not "every claim is proven". What the record supports: every value the answer quoted matches a response of a verified call, and the history of paid calls comes from the requester's ledger.
- Not "live" or "public" for anything that does not answer at its public address on the day of recording.

## Records this draft relies on

Branch `agent-mode`, `evidence/agent-mode-20261204.json` (Base Sepolia, 2026-12-04):

- A language model as the worker: the task above, 28 s, it chose the ETH and SOL APIs of three allowed, 2 of 2 paid calls verified, 6 of 6 quoted values matched.
- Claude Code as an MCP client of the live service: 42 s, the ETH and SOL APIs, one request for an API outside the mandate refused before payment.
- Not checked there: a public deployment of the MCP endpoint, other clients, chain finality.

## Decided by the owner (2026-12-04)

1. **A1–A2 show Claude Code connected over MCP** as "your own agent" (42 s in the record; the same thing a judge can do with one line).
2. The unverified call stays, as one short scene.
3. The "try it yourself" scene shows the public live demo if it answers at its public address on the day of recording; otherwise the handover entry, as in the current script. (Both are now one scene, L1, on the public demo. This merge is a proposal the owner has not confirmed yet.)
4. **Recording waits** until agent mode is merged and its screens are fixed.

## Cards

`video/cards/C1.png`, then `M2.png`–`M5.png` (the agent-mode versions of cards 2–5; source `video/cards.html`).

## Still open

- The commands and the prompt typed on screen in A1–A2, the page shown in A3, and the heading of the task report (the narration of A3 follows it).
- A rehearsal of A1–A3 with the final screens; none has been run for this draft.
- `video/NARRATION.md`, `video/RECORDING.ja.md` and the scene list in `video/build.py` still describe the current script.
