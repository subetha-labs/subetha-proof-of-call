# Demo concept: how Proof of Call is shown

Decision record for the presentation of the demo (page, reports, video). Status: **adopted** — built as a
prototype on branch `demo-polish`, approved by the owner on 2026-12-04, integrated into the product (pull request
#2) and served as the landing page of the public live demo. On the same day the owner made the requester flow (your
own agent hires a subagent, `specs/requester-agent.md`) the hero of the video; the landing page's recorded pair and
value inspection stay as they are.

Inputs: the working flows (single call; agent mode on branch `agent-mode`; the public service at
`demo.subethalabs.com`), two blind tests by an outside-judge stand-in, and an independent consultation with Codex
(`specs/reviews/demo-concept-consult-prompt.md`, `specs/reviews/demo-concept-consult.md`).

## 1. The problem with the demo as it is

It is correct and dry. The first screen is a form with three radio buttons; the result is a table of PASS/FAIL
rows and JSON. A judge does not feel the problem in the first ten seconds, and the strongest part of the story
(you cannot tell from an answer whether the paid call behind it happened) appears nowhere before a run finishes.
The video draft spends about 47 seconds before an agent is on screen.

## 2. The package

One line each; the copy is in section 3.

| Element | What it is | Where |
|---|---|---|
| Descriptor | "Receipts for paid API calls." | masthead, video end card |
| Headline | "Your agent says it checked. Did it?" | first screen, video cold open |
| Hero | **"Same answer. Different evidence."** Two answer cards with identical text. "Reveal the evidence" shows *Call verified* with its receipts on one and *Call not verified — no proof bundle* on the other, *Payment recorded* on both. A recorded, controlled pair: understanding it needs no paid run. | first screen |
| Inspect a quoted value | The exact matched literal in an answer is selectable. The detail shows the submitted quote, the JSON path(s), the API and call number, *Quote matched* and *Call verified* as separate marks, the recorded cost of the call, the transaction links, the decrypted response with the value marked, and "not checked: what the sentence means". | below the hero; later inside every task report |
| Requester's record | A compact receipt: the paid calls from the requester's ledger with a mark and a cost each (paid-but-unverified calls stay on it), the total against the cap, quotes matched, what is not checked, then the mandate. Answer and evidence first, mandate after. | page and reports |
| Two next actions | "Run a fresh API call" (the existing single-call scenarios: clearly one call, no language model) and "Connect your agent" (one MCP command, one tested prompt, a report link). | page |
| Test the boundaries | Three documented experiments: a quote absent from the verified response; an API outside the mandate; a real quoted value inside a misleading sentence — the third succeeds on purpose and is shown. | page, `/llms.txt` |
| Pinned examples | "Payment recorded. Call not verified." and "The answer mentions one call. The ledger shows two." and a refusal before payment, each a recorded testnet run with its report. | page, `showcase/` |

### Cut, and why

- **A fresh "run both" comparison**: two paid runs as the entrance fee to understanding; the skipped call holds a
  Router session for 180 s and would slow every visitor after it.
- **Leaderboard / "try to fool it" as a game**: invites request volume where budget and throughput are small, and
  a broad "can you fool it" promise is false by design (experiment 3).
- **Per-run social preview images, a hosted free-form chatbot, new APIs**: cost without changing what a judge
  understands. A hosted chatbot would also need a model key on a public box.
- **"Which one is lying?"**: suggests a lie detector. "Not verified" means there is no evidence, not a verdict
  about the worker.

## 3. First-screen copy (exact)

> **SubEtha Proof of Call** · Receipts for paid API calls.
>
> # Your agent says it checked. *Did it?*
>
> Two workers can return the same answer. Inspect the requester's record of which paid API calls were verified and
> which quoted values matched their responses.
>
> [ Worker A — answer ] [ Worker B — the same answer ]
>
> **[Reveal the evidence]**  →  *Same answer. Different evidence.*
>
> Controlled demonstration · recorded testnet runs · no wallet needed. The wording of the answer was fixed for the
> pair; Worker B handed in Worker A's text.
> **Call verification trusts the Router as witness. Answer correctness is not checked.**

After the reveal, each card closes with one sentence of limit: "This says the call happened and the quoted values
are in its response. It does not say the answer is right." / "This says nothing shows the call happened. It does
not say the answer is wrong."

The three marks and their fixed meanings, shown directly under the hero:

- **Call verified** — the named API was called in a TLS session the Router's Verifier witnessed, with the payment
  credential issued for this purchase.
- **Quote matched** — this exact value is a whole value of the response the requester decrypted itself.
- **Not checked** — whether a sentence is true, and how the worker reasoned. No mark on this page says an answer is
  right.

## 4. Claims line

May be said: the named API was called with the payment credential issued for this purchase, in a TLS session the
Router's Verifier witnessed; it answered 200; the requester decrypted the proven response itself; a quoted value
is a whole value of that response; the list of paid calls comes from the requester's ledger, not from the worker;
a request outside the mandate is refused before anything is signed.

May not be said: that an answer is correct, or that the worker's reasoning is; that anyone can verify this without
trusting the Router; who ran the session; that the worker used no other source; "the work is not accepted" or any
wording that implies escrow, refund or settlement of the worker's pay (payment to the Router happens before the
call and stays spent when the call is not verified).

## 5. The risk: "the mark means the answer is true"

A coloured mark next to an answer reads as "correct" unless the design fights it. Mitigations, all in the
prototype:

1. **No green anywhere.** *Call verified* is a blue stamp; *Quote matched* is a teal underline on the literal;
   *not verified* is amber with a dashed border. A test fails if a green enters the stylesheet.
2. **Marks sit on what they are about.** *Quote matched* is on the exact literal, never on a sentence or on the
   answer. Sentences without a quote carry a dashed "not checked" underline and can be selected to say so.
3. **Two marks, never one.** *Call verified* and *Quote matched* are always shown as separate statuses, with a
   third row "Not checked: what the sentence means".
4. **A false sentence that passes, shown on purpose.** One pinned answer contains a real value inside a sentence
   that states the opposite of the response. Its quote matches; the page says so and says why that is the limit.
5. **Both halves of the pair state their limit** in plain words (section 3).
6. **Fresh-eye check before recording** (section 8).

## 6. Video beat sheet (about 3:05, human narration, real captures)

Waiting is cut, not sped up; a visible "waiting omitted" note marks each cut.

| Time | On screen | Narration (one line) |
|---|---|---|
| 0:00–0:10 | First screen: two matching answers; reveal; "Controlled demonstration" visible | "These two workers returned the same answer, but only one supplied evidence of the API call it was paid to make. You cannot tell from the answer." |
| 0:10–0:25 | The two evidence panels: *Payment recorded* on both, *Call verified* / *Call not verified* | "Proof of Call lets the requester check paid API calls without relying on the worker's report. A missing proof leaves the call unverified, even though the payment already happened." |
| 0:25–0:40 | "Connect your agent": the MCP command, then Claude Code connected | "Your own agent can be the worker. One MCP connection, a test budget on our side, and it never gets the requester's keys." |
| 0:40–0:58 | The task, the allowed APIs and the cap | "The requester names the APIs and the budget. The agent chooses its calls; the requester approves and pays for each one." |
| 0:58–1:15 | The ETH and SOL tool calls, cut marks between waits | "Each approved call runs under the Router's zkTLS Verifier, and the requester decrypts the proven response itself." |
| 1:15–1:38 | The answer; select a value; JSON path and call appear | "This quoted value is a whole value of that verified response. The comparison the agent makes with it is still its own reasoning." |
| 1:38–1:56 | The requester's record; open one transaction | "The list of paid calls comes from the requester's ledger, including a call the worker leaves out of its answer." |
| 1:56–2:10 | An explicitly requested out-of-mandate call; "Refused before payment" | "Now I ask it for an API outside the mandate. The requester refuses before signing anything." |
| 2:10–2:28 | The three marks; the false-on-purpose sentence; the trust line | "This checks calls and quoted values, not whether an answer is true, and the requester trusts the Router as its witness." |
| 2:28–2:45 | "Existing / built during the event" | "The Router and its zkTLS existed before. I built the mandate, the requester's ledger, the task reports, the MCP entry and the Router's credential handover during the hackathon." |
| 2:45–3:05 | Public page: recorded run, fresh call, connect command | "Inspect a recorded run, run a fresh testnet call, or connect your own agent. Hire out the work and keep your own record of what you paid for." |

Not to be said: "No proof, so the work is not accepted." Say: "The call remains unverified."

## 7. The 30-second path for a judge who only opens the link

- 0–5 s: the headline and two matching answer cards.
- 5–10 s: reveal — *Call verified* against *Call not verified*, both recorded runs.
- 10–20 s: select one quoted value; its JSON path, its call, the response.
- 20–25 s: the requester's record; "not checked".
- 25–30 s: run a fresh call, or copy the MCP command.

Nothing in this path waits for a server job. For AI assistants the same distinction (recorded example, fresh run,
trust boundary) belongs in `/llms.txt` and `/api`, with links to the pinned records as JSON and HTML.

## 8. Three likely questions, with the answers to give

**"Why isn't an x402 receipt or a tool log enough?"** A payment receipt shows a payment, not that the required
call happened. A tool log is the worker's own account. Here the call is tied to the purchase's credential in a
session the Router's Verifier witnessed, and the requester decrypts the proven response itself.

**"Can a wrong answer still get the marks?"** Yes. A call can be verified and a quoted value can match inside a
wrong sentence; one of the pinned examples is exactly that. Reasoning and meaning are not checked, which is why
the marks sit on the call and on the literal and never on the answer.

**"Whom must I trust, and is this usable today?"** The requester trusts the Router as witness; the record is not a
proof a third party can check alone. Today it is a narrow testnet prototype: GET, small responses, some tens of
seconds per verified call. The fitting use is bounded, asynchronous paid research where it matters which source
was really called.

**Fresh-eye check** (to repeat with a person before recording): after 30 seconds on the first screen, ask "what
does the blue mark promise?" The acceptable answer is "that the API call happened and was witnessed". If the
answer is "that the answer is correct", the screen is changed before anything is recorded. The author's own pass
is recorded in `showcase/README.md`.

## 9. What exists on this branch

- `showcase/`: five pinned records from real testnet runs (JSON and report page each), the tools that produced
  them, and how to regenerate them.
- `live/public/showcase.html`, `showcase.css`, `showcase.js`, `showcase-data.js`: a standalone prototype of the
  new first screen. It reads only the pinned records and makes no request.
- `tests/showcase.test.ts`.

Not done here, on purpose (other work owns those files): the live page, the reports' wording, `/llms.txt`, the
service routes. `showcase/README.md` lists what integration needs, file by file.
