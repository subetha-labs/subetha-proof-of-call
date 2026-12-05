# Demo video, seventh draft: a pitch with one real run inside it

Status: **third revision of the seventh draft, not approved; nothing recorded.** Written 2026-12-05 for the
recording of 2026-12-06 14:00–18:00 JST. This revision applies the coordinator's final lines after a judge's read
(narration only) and a truth review. The sixth draft ([VIDEO-SCRIPT-v6.draft.md](VIDEO-SCRIPT-v6.draft.md)) stays for
comparison.

The lines to read are in [video/NARRATION-v7.md](video/NARRATION-v7.md) (build.py format, the same text as the
scene table, with a Japanese gloss). **392 words, 12 scenes, about 3:43** at 1.95 words per second with 2 s between
scenes (201.0 s of speech + 22 s = 223.0 s; S1 lost three words after the last review, so the scene times below run about 1.5 s early from S2 on). Target 3:45; hard limit 4:00.

**The demo block** (D1, D2, D3, D4, R1, X1, E1) runs from 0:54 to 2:56: **122 s, 54% of the runtime.** **The real
product is on screen** in S1 and in the whole demo block: **141 s, 63%.**

## What the research said, and its limit

From search extracts of ethglobal.com pages for 2026 events, ENS prize pages of 2026 events, Devpost guidance and
one judge's write-up. **The Agentic Markets event's own page could not be read: every rule below must be checked on
that page before submission.**

- Rules: 2 to 4 minutes (rejected outside); 720p or more; no speed-up; a spoken explanation (not music and text);
  no phone recording of a screen; no synthetic voice. Spec-driven AI workflows are allowed, with the spec files,
  prompts and planning artifacts in the repository.
- Criteria: Technicality, Originality, Practicality, Usability, WOW factor. A partner prize is judged by the partner
  from the submitted materials: for ENS, this video is the main evidence.
- Shape: what it is and for whom in the first 15 seconds with the product on screen; the problem in one concrete
  case; one end-to-end run of the real product, narrated, waits cut, 55 to 65% of the runtime; then the sponsor's
  technology on screen; then what was built during the event and one honest limit; close on the one-line identity.
- ENS prizes in 2026: a functional demo with no hard-coded values; ENS not as a cosmetic add-on; for agents, how ENS
  improves identity or discoverability (naming agents, subname registries, text records, ENSIP-25, ENSIP-26); recent
  events asked for ENSv2 on Sepolia. Say the feature names aloud and show a record being read at runtime.

## House style

The owner's earlier pitch and demo scripts: the problem and who is speaking; one "why now" with one real number; the
plan before the demo; a split screen in the demo; short declaratives with concrete numbers; one forward-looking line
instead of a caveat scene; the vision, then "Thank you." **True, only unqualified:** every sentence is true as
spoken; its qualification is in the matrix below or on screen.

**Do not say:** trustless, audited, production-ready, verified identity, proves the answer is correct, anonymous,
private, secure without qualification, partners, customers, delegate or delegation, "any agent", "everything else is
new", "nothing is hard-coded", "decentralized", "no wallet needed" (it is on screen, for the public page only; in
speech it collides with "your own key"), "a paid call only counts when …" (an unverified call still costs), "your key
signs every payment" (the Router's upstream payment and the public page's sponsored requester are other keys).
Never call the sub-worker an AI or an agent that thinks. Never call the no-call copy of X1 a worker or an agent
that ran the task. Never say a worker "calls" the API. Never say the worker hired the sub-worker after the agent
was closed (in rehearsal 1 it had done so about a second before). Never say the hires shown on the public page are
the hire made on the Mac.

## Scenes

Times are planned. "Lights" names what is lit on the right-hand flow diagram (production notes below).

| ID | Time | Picture | On screen | Line |
|---|---|---|---|---|
| S1 | 0:00–0:19 | clip F: the finished public nested hire, `demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1` | Address bar in frame; the VERIFIED badge; "1 verified call(s) · 1 by its sub-worker"; a slow scroll to the budget tree. Labels added in editing: TESTNET; "Public page: SubEtha's sponsored requester" | This is Proof of Call. Your agent hires another agent to make paid API calls. Today you take its word that they happened. Here, a call is verified only when its proof checks out. |
| S2 | 0:21–0:35 | card V2 (why now) | **100,000,000+ x402 transactions on Base** (footer: "Chainalysis, cumulative through Q1 2026"). Below: "Next, agents hire agents. That cannot run on 'trust me'." | I'm the founder of SubEtha. Agents already pay for APIs: x402 passed a hundred million transactions on Base. Next, agents hire agents. That cannot run on "trust me". |
| S3 | 0:37–0:52 | card V3 (the plan) | **Watch. Four steps.** 1 My agent hires a worker, by its ENS name → 2 The worker brings in a second one → 3 I quit my agent mid-job → 4 I come back to a verified record | Watch. My agent hires a worker by its ENS name; that worker brings in a second one. I quit my agent mid-job, and come back to a verified record. |
| D1 | 0:54–1:11 | split: clip C part 1 (Claude Code) + diagram | Left: `resolve_worker` → address, endpoint, block; `create_mandate` summary (eth-snapshot only, 0.03 test USDC, 2 calls); `hire_worker` → task id. Lights: my agent → my requester → worker (ENS · LLM) | On the left, Claude Code. I ask it to hire research dot subetha-agents dot eth, an LLM agent. ENS gives its endpoint and its signing key. One paid API, a three-cent budget. |
| D2 | 1:13–1:29 | split: clip C part 1 (the quit), then clip D (the requester's terminal) + diagram | Left: Claude Code exits to the shell prompt; then the requester's terminal: `request hire_worker: accepted task-…`, the five `disclosure:` lines. Lights: "my agent" greyed out; my requester (my Mac · my key) lit | Now I quit Claude Code. Nothing stops. My requester, a small program on my Mac, checks every request against the budget, and my key authorizes each purchase. No LLM ever signs. |
| D3 | 1:31–1:44 | split: clip D + diagram | Left: `hire seq 1: child c-… bound` (already on screen). Lights: worker → sub-worker (ENS · script), with 0.03 → 0.012 | The worker has hired a sub-worker, also by ENS name. My requester gives it a slice of the worker's budget, and pays for the sub-worker's call. |
| D4 | 1:46–2:01 | split: clip D + diagram | Left: `call 1 execution started`, the wait cut under a "Waits cut" label, `call 1 VERIFIED`, `child … ended (answered)`. Lights: my requester → SubEtha's witness → paid API, the proof back to my requester; the take's own duration ("39 s" in rehearsal 1) | The worker never calls the API itself. SubEtha's witness makes the call and returns a zkTLS proof. My requester verifies it right here. About forty seconds, end to end. |
| R1 | 2:03–2:18 | split: clip C part 2 + diagram | Left: the agent's summary: 1 call verified, for `worker-01.subetha-agents.eth`; 2 of 2 values matched, with the two prices; both workers' signatures valid; audit 0 disagreements. Lights: the whole path, green | I reopen Claude Code. One paid call: proven. Both prices in the answer: found in the proven response. Both workers: signed with the keys their ENS names point to. |
| X1 | 2:20–2:34 | clip H1: the public page `demo.subethalabs.com/hire/155cf60c4d34e70a4af7dfa7` | The hired worker's card (the answer; 6 of 6), then the second card: the same words; 0 of 6; no paid call; **the page's own label readable** (below). Caption added in editing over the second card: **A copy made by this demo: same words, no paid call** | And if an agent skips the call? Here is the same answer, word for word, handed in with no paid call behind it. Six values claimed. Zero backed. Caught. |
| E1 | 2:36–2:56 | clip E, live on `demo.subethalabs.com/hire`, then the check panel of a finished hire | 1. Type `research.subetha-agents.eth`, press Resolve: the records appear (address, `agent-endpoint[mcp]`, `agent-context`, the block). 2. The on-chain directory of `subetha-agents.eth` (`research`, `worker-01`). 3. "Check the signatures yourself" on hire 39ca, a `cast wallet verify` line visible (not read aloud). Labels added in editing, one per step: **ENSv2 · Sepolia · subname** / **ENSIP-26 text records · address record · read at one pinned block** / **Directory: the subname registry's events, read on chain** / **Anyone can check a signature: one command** | ENS does real work here. Each worker is an ENSv2 subname on Sepolia. Text records carry the agent's endpoint and description; the address record names its signing key. This directory comes straight from the subname registry on chain. |
| B1 | 2:58–3:18 | card V5 | Three columns: **Existed before** (the SubEtha Router; its proof method, zkTLS) · **New in this hackathon** (the witness server, on top; the requester, and its toolkit on npm; ENS workers, and the `/hire` page; sub-hiring) · **Today → next** (SubEtha runs the witness and sees each call in plain text → independent witnesses). **Footer: "In this demo SubEtha also runs both workers and the public page's requester"** | The Router and its proof method existed before. New in this hackathon: the witness server on top, the requester, the ENS workers, and sub-hiring. Today SubEtha runs the witness and sees each call in plain text; independent witnesses are next. |
| C1 | 3:20–3:45 | card V6 (the close) | **Hire an agent by its ENS name. Pay with your own key. Keep proof of every verified call.** `demo.subethalabs.com/hire` · `npm i -g @subetha/proof-of-call`. Footer: "Testnet. Public page: sponsored test funds, no wallet" · the repository. Holds through "Thank you." | Agents hiring agents will need proof, not promises. Proof of Call: hire an agent by its ENS name, pay with your own key, keep proof of every verified call. Try it today on testnet, at demo dot subethalabs dot com slash hire, or from npm. Thank you. |

The page's own label on the second card of X1 (`LOCAL_NOCALL_LABEL` in `live/src/hire.ts`), which must be readable
in the clip:

> Local labelled no-call worker (no ENS name, no signature, run by this service): it hands in the hired worker's answer and claims word for word, without asking for any paid call.

B1 follows the house rule: the voice names the witness and plaintext; that SubEtha also runs both workers and the
public page's requester is **on screen** in that scene (the card's footer), not spoken.

### Length, and the demo's share

392 words; 201.0 s of speech; eleven pauses of 2 s; **223.0 s, about 3:43**.

| Measure | Seconds | Share of 224.6 s |
|---|---|---|
| Demo block by planned time: D1 start (0:54) to E1 end (2:56), its inner pauses included | 121.7 | **54%** |
| The same, speech only (D1, D2, D3, D4, R1, X1, E1) | 109.7 | 49% |
| The real product on screen: S1 plus the demo block | 140.7 | **63%** |

**Cut order if the read runs long** (not applied; each removes words, not a statement, until step 4): (1) D4 ", end
to end" (3 words); (2) D3 "also" and C1 "today" (2 words); (3) E1 "ENS does real work here." (5 words; the judge
called the scene's middle flat, not this line, so cut it last of the three); (4) S2 "Next, agents hire agents." (4
words). Never cut: S1's last sentence, S2's number and "trust me", "No LLM ever signs", X1 whole, E1's feature
names, B1's "existed before" sentence and "sees each call in plain text".

## Where the lines differ from the coordinator's final wording

One change:

| Scene | Given | Here | Why |
|---|---|---|---|
| X1 | "And an agent that skips the call?" | "And if an agent skips the call?" | The scene shows a copy made by the demo service, not an agent that skipped a call. "An agent that skips the call? Here is …" points at the card as that agent; "if an agent skips the call? Here is the same answer … handed in with no paid call behind it" asks about the case and then shows what the record does with it. One word longer; the punch ("Six values claimed. Zero backed. Caught.") is untouched |

Checked as asked, and kept as given:

- **X1** against the record (`evidence/witness-hire-20261204T1801Z-hire1-155cf60c4d34e70a4af7dfa7.json`): the hired
  worker's 6 claims, 6 matched; the contrast's answer text identical to the hired worker's; its 6 claims, 0 matched;
  no call; nothing reserved or paid ("This worker asked for no call"). "Six values claimed. Zero backed." and "handed
  in with no paid call behind it" are true. "Caught": the record marks every one of the six as not backed.
- **S1 "on your machine"**: true of the product (the toolkit's requester verifies the proof locally). The page under
  the line is the sponsored requester's record, on SubEtha's machine: hence the on-screen label "Public page:
  SubEtha's sponsored requester". Acceptable as the product statement with that label; without the label it is not.
- **D3 "a slice of the worker's budget"**: the sub-worker's budget is carved out of the worker's, and each payment
  is checked against both (`README.md`, variant D).
- **D4 "The worker never calls the API itself"**: in the witness flow the witness's executor runs the session; the
  worker only names the API it wants (`README.md`, "How it fits together").
- **C1 "pay with your own key"**: the toolkit. "No wallet needed" is on screen only, for the public page.

## Claim / source matrix

Kinds: **fact**, **take-dependent** (true of rehearsal 1; compared with the take that is used), **third-party**,
**owner-attested**, **vision**, **framing**.

| # | Sentence | Kind | Source, and the qualification that is not spoken |
|---|---|---|---|
| 1 | This is Proof of Call. | framing | The page on screen |
| 2 | Your agent hires another agent to make paid API calls. | framing | The setting (`README.md`, first section). Loosely "to make": the hired agent asks for the calls (D4 says so) |
| 3 | Today you take its word that they happened. | framing | `README.md` ("Your agent says it checked. Did it?") |
| 4 | Here, a call is verified only when its proof checks out. | fact | `README.md` (a verified call: "the requester verified the proof and decrypted the response with its own key"); `packages/toolkit/README.md` ("verified on your machine"). On the public page the machine is the sponsored requester's (on-screen label) |
| 5 | I'm the founder of SubEtha. | owner-attested | owner |
| 6 | Agents already pay for APIs: x402 passed a hundred million transactions on Base. | third-party | Chainalysis: "well over 100 million cumulative transactions" on Base through Q1 2026, https://www.chainalysis.com/blog/x402-agentic-payments-adoption/ (as cited in the owner's earlier submission kit). **Not re-read for this draft; re-open the page before recording.** The card names the source and scope |
| 7 | Next, agents hire agents. That cannot run on "trust me". | vision | The speaker's view |
| 8 | Watch. My agent hires a worker by its ENS name; that worker brings in a second one. I quit my agent mid-job, and come back to a verified record. | take-dependent | Rehearsal 1: hire accepted 03:30:27.9; sub-worker bound 03:30:32.9; Claude Code exited 03:30:34; call verified 03:31:04.9; ended 03:31:06.7. "Mid-job" holds; no order between the sub-hire and the quit is asserted |
| 9 | On the left, Claude Code. I ask it to hire research dot subetha-agents dot eth, | take-dependent | Rehearsal 1, first prompt |
| 10 | an LLM agent. | owner-attested | The operator's statement (`README.md`, "What runs behind a worker's name") |
| 11 | ENS gives its endpoint and its signing key. | fact | `packages/toolkit/README.md` (`resolve_worker`); rehearsal 1. Precisely: the address whose key must sign |
| 12 | One paid API, a three-cent budget. | take-dependent | Rehearsal 1: "eth-snapshot only … 0.03 test USDC in total, 2 calls". Test USDC |
| 13 | Now I quit Claude Code. Nothing stops. | take-dependent | Rehearsal 1: 32 s of the hire ran after the exit. New paid calls do stop if the requester program stops |
| 14 | My requester, a small program on my Mac, checks every request against the budget, | fact | `README.md` (variant D: every payment checked against the budget tree before the key signs) |
| 15 | and my key authorizes each purchase. | fact | `README.md` ("How it fits together": the requester signs the payment with its own key; the Router then pays the API from its own balance). "Each purchase" = the requester's payment for each call |
| 16 | No LLM ever signs. | fact | `packages/toolkit/src/mcp.ts` (the key is read from its file by the requester program at signing time only); workers hold no key and no payment header |
| 17 | The worker has hired a sub-worker, also by ENS name. | take-dependent | Rehearsal 1 (`hire seq 1: child … bound`, before the exit). Precisely: the worker asks, the requester hires; the task text asks the worker to do so |
| 18 | My requester gives it a slice of the worker's budget, and pays for the sub-worker's call. | fact / take-dependent | `README.md` (variant D); rehearsal 1 (0.011 of 0.03 and of 0.012) |
| 19 | The worker never calls the API itself. | fact | `README.md` ("How it fits together": W only names which permitted API it wants; W never receives a payment credential) |
| 20 | SubEtha's witness makes the call and returns a zkTLS proof. | fact | Same section (the executor runs the TLS session under the Verifier and returns an encrypted proof bundle). Proxy mode |
| 21 | My requester verifies it right here. | fact / take-dependent | `packages/toolkit/README.md`; rehearsal 1 (`requester: call 1 VERIFIED`) |
| 22 | About forty seconds, end to end. | take-dependent | Rehearsal 1: 39 s from `hire_worker` accepted to the sub-worker's end |
| 23 | I reopen Claude Code. One paid call: proven. | take-dependent | Rehearsal 1: 1 call reserved in the whole hire, verified. "Proven" to a requester that trusts SubEtha's witness |
| 24 | Both prices in the answer: found in the proven response. | take-dependent | Rehearsal 1: 2 values matched; one sentence of the answer not checked. Not a statement that the answer is right |
| 25 | Both workers: signed with the keys their ENS names point to. | fact / take-dependent | `agents/requester/src/hire.ts`, `child-runner.ts`. Rehearsal 1 listed the worker's signatures only; **the recording prompt asks for the sub-worker's too** |
| 26 | And if an agent skips the call? | framing | — |
| 27 | Here is the same answer, word for word, handed in with no paid call behind it. | fact | `evidence/witness-hire-20261204T1801Z-hire1-155cf60c4d34e70a4af7dfa7.json` (`contrast.answer.text` equals `hire.answer.text`; `contrast.calls` empty); `live/src/hire.ts` (`LOCAL_NOCALL_LABEL`). Handed in by the demo service as a labelled copy, not by a worker that ran the task: the page's label and the caption say so on screen |
| 28 | Six values claimed. Zero backed. Caught. | fact | Same file: 6 contrast claims, 0 matched, each `call_unknown`; nothing reserved or paid |
| 29 | ENS does real work here. | framing | Rows 30–32 |
| 30 | Each worker is an ENSv2 subname on Sepolia. | fact | `specs/ens-registration.md` |
| 31 | Text records carry the agent's endpoint and description; the address record names its signing key. | fact | `packages/identity/src/ens.ts` (ENSIP-26 keys `agent-endpoint[mcp]`, `agent-endpoint[web]`, `agent-context`; the address record; one pinned block, CCIP-Read off) |
| 32 | This directory comes straight from the subname registry on chain. | fact | `live/src/hire-directory.ts` (the parent's subregistry found from the RootRegistry; its `LabelRegistered` events; at most 25 listed) |
| 33 | The Router and its proof method existed before. | fact | `README.md` ("What existed before the hackathon and what is new"). Also pre-existing, not spoken: the SubEtha protocol, the vendored Router client, the `delivery` binary |
| 34 | New in this hackathon: the witness server on top, the requester, the ENS workers, and sub-hiring. | fact | Same table: the witness gateway and TLS executor runner; the mandate, policy check, ledger, verdicts and toolkit; the worker service and the ENS names; variant D |
| 35 | Today SubEtha runs the witness and sees each call in plain text; | fact | `README.md` ("Privacy from SubEtha"). On screen in the same scene: SubEtha also runs both workers and the public page's requester ("Independent parties on the demo") |
| 36 | independent witnesses are next. | **vision, owner-attested** | **Not in the repository** (see below) |
| 37 | Agents hiring agents will need proof, not promises. | vision | The speaker's view |
| 38 | Proof of Call: hire an agent by its ENS name, pay with your own key, keep proof of every verified call. | fact | Rows 4, 11, 15; `packages/toolkit/README.md` (the evidence, verdicts and ledger stay in your data directory; `poc audit` re-checks them). The toolkit; on the public page the key is the sponsored requester's (card footer) |
| 39 | Try it today on testnet, at demo dot subethalabs dot com slash hire, or from npm. | fact | `README.md` ("Status of each piece"). Hires on the page are limited per address and per hour; toolkit 0.1.2 is published (checked from the registry on 2026-12-05) |
| 40 | Thank you. | — | — |

### The README and row 36

"Independent witnesses are next" is not contradicted by the repository, and not supported by it: the README's two
"what comes next" lists and its "Not built" row name other things (per-order keys with a sealed envelope, ERC-7710
delegation, Router-held budgets, POST bodies, a portable receipt, paying the worker); `docs/ARCHITECTURE.md` says
"exposing the Verifier off-host is not planned for this submission" (the submission's scope). In favour: the toolkit
takes any witness origin (`poc setup --witness`). The truth review accepted the line as owner-attested roadmap.

## How this draft answers the judging criteria

| Criterion | Scene and line that carries it |
|---|---|
| Technicality | D2 ("checks every request against the budget … No LLM ever signs."), D3 (a slice of the worker's budget), D4 ("SubEtha's witness makes the call and returns a zkTLS proof. My requester verifies it right here.") |
| Originality | S1 ("a call is verified only when its proof checks out"), D3 (a worker hiring a sub-worker under the requester's budget), X1 |
| Practicality (complete, usable now) | S1 (a finished public hire on screen from the first second), **X1 (a lie is caught, on a public record anyone can open)**, C1 ("Try it today on testnet … or from npm") |
| Usability (UI, UX, DX) | D1 (one request to Claude Code hires a worker by name), R1 (the record in four short facts), E1 (type a name, Resolve) |
| WOW factor | **X1 ("Six values claimed. Zero backed. Caught.")**, D2 ("Now I quit Claude Code. Nothing stops."), D4 ("About forty seconds, end to end.") |
| ENS prize | E1 (ENSv2 subnames on Sepolia, ENSIP-26 text records, the address record as the signing identity, the directory from the subname registry, records read live), D1 ("ENS gives its endpoint and its signing key"), D3 ("also by ENS name"), R1 ("signed with the keys their ENS names point to") |
| What was built during the event, and one honest limit | B1 |

## Production notes

### Clips

| Clip | Scene | What, and status |
|---|---|---|
| F | S1 | The finished nested hire 39ca: badge, whole-hire line, slow scroll to the budget tree; address bar in frame. The fifth draft's clip F, now the opening. Two labels added in editing |
| C part 1 | D1, start of D2 | Claude Code: resolve, mandate, hire, quit. As in the guide. **Quit as soon as the task id shows** |
| D | D2, D3, D4 | The requester's terminal. As in the guide. "Waits cut" label |
| C part 2 | R1 | Claude Code reopened. The summary must list both workers' signature checks |
| **H1 (returns)** | X1 | The public page 155cf60c: the hired worker's card, then the copy's card with the page's label readable. One caption added in editing |
| **E (new)** | E1 | Live on `/hire`: type the name, Resolve, the records; the directory; then the check panel of hire 39ca with a `cast wallet verify` line visible. It replaces the fifth draft's separate clips P, N1 and N2 (the `cast` line is shown on the page, not run in a terminal). Four labels added in editing. Hire is not pressed |
| Dropped | — | N2 (the `cast` line run in a terminal), T (the npm line in a terminal: it is on the closing card), P as its own clip; the sixth draft's cards F1, F2, F9, F10 |

Cards, rendered to `demo/video/cards/`: **V2** (why now, S2), **V3** (the plan, S3), **V5** (before / new / today →
next, with the footer, B1), **V6** (the close, C1).

Rehearsal 1 (2026-12-05, headless, toolkit 0.1.1) covers rows 8–9, 12–13, 17–18, 21–24 of the matrix. Not covered by
any rehearsal: the interactive Claude Code screen, toolkit 0.1.2, the sub-worker's signature lines in the agent's
summary (row 25), clip E (in particular that the directory lists both names when it is recorded).

### The split screen (scenes D1, D2, D3, D4, R1)

One persistent vertical flow on the right:

```
my agent (Claude Code)
      │
my requester  ·  my Mac  ·  my key
      │
the worker  ·  ENS  ·  LLM
      │
the sub-worker  ·  ENS  ·  script
      ┆
SubEtha's witness ──▶ paid API
      └── proof ──▶ my requester
```

Lit: D1 my agent → my requester → worker; D2 my agent greyed, my requester lit; D3 worker → sub-worker with 0.03 →
0.012; D4 my requester → witness → paid API and the proof back; R1 everything, green.

**What build.py can do today:** one picture per scene, a card PNG or one part of one screen recording (`in`/`out`,
optional `crop`), scaled and padded to 1920×1080, last frame held, subtitles burned in. It cannot place an image
beside a recording, overlay a label or caption, or change the picture inside a scene.

**The cheapest way by tomorrow:** keep build.py and hand it pre-composed clips. Five diagram states as full-frame
PNGs (the diagram in the right 700 px, the left empty), drawn in `cards.html`; one ffmpeg command per demo scene
that crops the scene's terminal from the recording, scales it to about 1150 px wide and overlays it on that scene's
PNG. The same step joins the parts of clip E and adds the labels and captions (S1's two, "Waits cut", X1's one, E1's
four). Lighting is per scene, not per sentence; nothing is animated.

Estimate: the five diagram states 1.5 hours and the compose commands with a check of every scene's frames 1 hour
(**2.5 hours for the split screen**); the labels and captions on S1, X1 and E1 and the join of clip E 1 hour; a first
assembled cut with the owner's voice 0.5 hour. **About 4 hours in all** (the four cards are done). Each terminal
should be no wider than about 100 columns at 18–20 pt so that it stays legible at 1150 px. Without the split screen
(full-screen terminals; the flow only on card V3) the film still follows the research's shape.

## Before this can be recorded, and before it is submitted

1. The owner approves the lines and the four cards; decides the split screen or full-screen terminals; row 36 stays
   as owner-attested roadmap or goes into the README's "what comes next".
2. The Chainalysis page re-read for row 6.
3. Toolkit 0.1.2 on npm; the payment scope written; one interactive rehearsal on the Mac (RECORDING.ja.md, "第 7 稿").
4. **Before submission: read the Agentic Markets event's own page for its video rules** — the research could not.
5. **Before submission: the spec-driven rule.** In the repository: `specs/` (requirements, designs, tasks, the ENS
   registration; `specs/router-credential-handover/`), `specs/reviews/` (156 files with an index), `docs/HACKATHON.md`,
   `docs/AI-USAGE.md`, and this video's scripts and rehearsal record under `demo/`. Not found, to check against the
   rule's wording: 46 review outputs in `specs/reviews/` without a matching `-prompt.md` (54 prompts are there); a
   record of the prompts given to the implementing tool, as distinct from the specs and the review prompts; the
   prompts behind this video's drafts.
