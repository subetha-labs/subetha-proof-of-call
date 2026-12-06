**Superseded by the seventh draft, [VIDEO-SCRIPT-v7.draft.md](VIDEO-SCRIPT-v7.draft.md) (2026-12-05): the same facts and clips, told as a pitch. Kept for comparison.**

# Demo video, sixth draft: the problem first, then the product, then the demo

Status: **draft, not approved; nothing recorded.** Written 2026-12-05 for the recording of 2026-12-06 14:00–18:00
JST. Third revision of the sixth draft, after two cold reads by a first-time viewer and a truth review: the lines
are the coordinator's final wording, with one phrase changed (E1). The facts, the clips and the rehearsal results of
the fifth draft ([VIDEO-SCRIPT-v5.draft.md](VIDEO-SCRIPT-v5.draft.md)) are kept. One cut only. Hard limit 4:00.

**Length: 408 words, about 3:49**, inside the 3:50 bound, after two cuts decided on 2026-12-05 (named under the
scene table).

The lines to read are in [video/NARRATION-v6.md](video/NARRATION-v6.md) (build.py format, the same text as the
scene table below, with a Japanese gloss). The recording steps are in
[video/RECORDING.ja.md](video/RECORDING.ja.md).

The one promise of the video (on card F2, 10 words): **Hire an agent. Keep your own record of its calls.**

## Story spine

1. **Problem.** Agents hire other agents. You give one a task and a budget for a paid API. It says it used the API.
   Did it, or did it answer from memory?
2. **Why it is hard.** A worker's answer, and a copy of it with no paid call behind it: identical words. The answer
   does not show which is which.
3. **What we do.** The worker never calls the API itself; it asks. The requester, a program on your own machine,
   pays. SubEtha's witness, a server, makes the call and proves what was sent and received. The record is yours.
4. **Proof on screen.** My agent hires a worker by ENS name. I close my agent; the requester keeps the job going.
   The worker gets a second worker. I come back and my agent reads the requester's record: one paid call, proved
   and checked, both prices in the answer found in the response. A public signature can be checked by anyone.
5. **What is trusted.** SubEtha: its witness makes the call and sees it in plain text, and in this demo I run every
   party. What you do not have to trust: the worker's word.
6. **What is new.** The Router and its proof method existed; the witness server built on them, the requester, the
   workers, sub-workers and the toolkit are new.
7. **Try it.** The public page, no wallet; or the toolkit from npm.

## One name for each actor

Each is introduced once, by what it does, and never called anything else in speech.

| Name in speech | Introduced in | As | On screen it may also read |
|---|---|---|---|
| the worker | S2, S3 | "a worker's answer" (S1 calls it "one", an agent you hire); "The worker never calls the API itself. It asks." | `research.subetha-agents.eth` |
| the requester | S3 | "A program on your own machine, the requester, pays." | `poc serve` (not spoken) |
| SubEtha's witness | S3 | "SubEtha's witness, a server, makes the call and proves what was sent and received." | `witness.subethalabs.com` |
| my agent | E1 | "This is my agent, Claude Code." | Claude Code |
| the sub-worker | D2 | "a second worker, a simple script … the sub-worker" | `worker-01.subetha-agents.eth`, `child` |

Not spoken at all: "your side", "your own software", "helper", `poc serve`, "my Mac" as an actor (it is only a
place: "running on my Mac"), mandate, zkTLS, quote, audit, disagreements, private purchase, executor, Verifier, proxy
mode, variant D, MCP, x402. "zkTLS", `create_mandate` and the audit's result are on screen.

Who does what to a call, said the same way every time: a worker **asks for** (requests) a call; the requester
**pays** for it; the witness **makes** it and **proves** it. S1's "says it used the API" is the worker's claim.

## What a first-time viewer knows, scene by scene

If a scene needs a word or an actor that the left column does not hold yet, the scene is wrong.

| Scene | What the viewer knows when it starts | What this scene adds |
|---|---|---|
| S1 | nothing | You, and an agent you hire. You give it a task and a budget for a paid API. It says it used the API. The question: did it, or did it answer from memory? |
| S2 | you; a hired agent; a paid API; the question | The hired agent is "a worker". Its answer, and a copy of that answer with no paid call behind it. Identical words. The answer does not show which is which |
| S3 | the problem; "worker"; "paid call" | The product's name. The worker never calls the API itself; it asks. "The requester", a program on your own machine, pays. "SubEtha's witness", a server, makes the call and proves what was sent and received. The record is yours |
| E1 | worker, requester, witness, budget | "My agent" (Claude Code). It finds a worker by ENS name; the worker is an LLM agent; the name gives where to connect and the key that must sign the answer. A budget; one allowed paid API, for ETH prices; the hire. (The task is now known: ETH prices) |
| D1 | my agent; the requester; the worker is hired | The agent is closed and the job keeps going, because the requester is still running. It is not an LLM. It checks requests against the budget and signs the payments |
| D2 | the requester, the worker, the budget, ENS names, ETH prices | The worker asks for a second worker by ENS name, a simple script, to fetch the prices: "the sub-worker". The requester checks the name, gives it part of the budget, pays for its call |
| E3 | my agent; the requester; the sub-worker; the witness proves calls; the prices | The record: one paid call, requested by the sub-worker; the witness proved it and the requester checked the proof; both prices in the answer are in that response |
| E4 | a key must sign the answer (E1); ENS records (E1) | Each worker signs its answer; the requester checks that against the ENS record; a public signature can be checked with one command |
| S9 | SubEtha's witness makes calls and proves them; the requester checks | Who is trusted (SubEtha; it sees the request and the response in plain text; the speaker runs every party here). What need not be trusted (the worker's word). What is not judged (whether the answer is right) |
| S10 | everything shown | Who is speaking (the founder). What existed before (the Router and its proof method). What is new |
| S11 | everything | Where to try it: the public page, no wallet; or the toolkit, named Proof of Call, from npm. The promise again |

## On-screen text for the first three scenes (the sound-off test)

The first minute must state the problem and the promise without audio. Two of the three scenes are cards; all three
carry the burned-in subtitles of build.py as well.

| Scene | Picture | Text on screen |
|---|---|---|
| S1 | card F1 | Kicker: WHEN AN AGENT HIRES AN AGENT. Headline: **It says it used the paid API. Did it?** Three boxes: "You and your agent — A task, and a budget — for a paid API the job needs" → "The worker you hired — “Done. I used the API.” — an answer, and nothing else" **?** "The paid API — Was it really called? — or did the answer come from memory?" Footer: "From the answer alone, you cannot tell" |
| S2 | clip H1 (the public page `/hire/155cf60c…`) | Left card: the hired worker's answer, 6 of 6. Right card: the same words, 0 of 6, no paid call, under the page's own label (below). Two captions added in editing. Top of frame, whole scene: **Same words. Only one has a paid call behind it.** Over the right-hand card, while it is in frame: **A copy made by this demo: same words, no paid call** |
| S3 | card F2 | Kicker: SUBETHA PROOF OF CALL. Headline (the promise): **Hire an agent. Keep your own record of its calls.** Four boxes: "The worker — Asks — it never calls the API itself" → "The requester — Pays — a program on your own machine" → "SubEtha's witness — Makes the call, and proves it — what was sent, what was received" → "The record — Is yours — not the worker's word" |

The page's own label for the right-hand card (`LOCAL_NOCALL_LABEL` in `live/src/hire.ts`, also `contrast.label` in
the page's API answer), which must be readable in the clip:

> Local labelled no-call worker (no ENS name, no signature, run by this service): it hands in the hired worker's answer and claims word for word, without asking for any paid call.

The page calls it a "no-call worker"; the voice and the captions call it a copy, because that is what it is: the
service copies the hired worker's answer and checks it against an empty record. No second worker ran the task.

The captions of S2 are new work for the assembly (build.py has no caption overlay): they are added to the clip file
before the build, like the joins for E4 and S11.

## Sources

Every fact of the fifth draft keeps its source: see the table "Sources of every fact said or shown" in
[VIDEO-SCRIPT-v5.draft.md](VIDEO-SCRIPT-v5.draft.md) (record 39ca, record 155cf60c, the README sections, rehearsal
1). What this draft says, checked again for this revision:

| Said | Source, and how far it goes |
|---|---|
| S1: "AI agents now hire other agents." "Or did it answer from memory?" | A premise and a question, not a measurement or a finding. No number is attached |
| S2: "a worker's answer, and a copy of it with no paid call behind it. The words are identical." | `live/src/hire.ts` (`LOCAL_NOCALL_LABEL`; the contrast is built from the hired worker's saved answer and claims); `evidence/witness-hire-20261204T1801Z.md`; the page `/hire/155cf60c…` (hired worker: 1 paid call, 6 of 6; the copy: no call, 0 of 6) |
| S3: "The worker never calls the API itself. It asks." | `README.md` ("How it fits together": W only names which permitted API it wants next; W never receives a payment credential) |
| S3: "the requester, pays" | `README.md` (R signs the payment with its own key); `packages/toolkit/README.md` ("Trust statement") |
| S3: "SubEtha's witness, a server, makes the call and proves what was sent and received." E3: "The witness proved it" | `README.md` (a verified call; the executor runs the TLS session under the Verifier and returns an encrypted proof bundle; the requester verifies the proof and decrypts its own copy). **A statement to someone who trusts SubEtha's witness; S9 says so. No line says or implies a trustless proof** |
| E1: "which key must sign the answer" | The worker's acceptance and its answer are both signed with the key of the name's address record (`packages/toolkit/README.md`, `hire_worker`, `get_result`); rehearsal 1 (signing address `0x3b20…9Bb3`; acceptance and answer valid) |
| E1: "one paid API for ETH prices" | The witness catalogue's `eth-snapshot`: "ETH perpetual market snapshot: mark price, previous day price, 24h change" (record 39ca, `apis[0].description`); rehearsal 1 (mandate "eth-snapshot only") |
| D1: "it signs my payments" | `README.md` (variant D: "your requester signs every payment"); the key is the speaker's test key |
| D2: "asks for a second worker … by its ENS name"; "The requester checks that name" | The worker's hire request names the sub-worker (`agents/worker-service/src/delegated.ts`, `hireActionFor`); the requester accepts only a configured name (`checkHire` with `allowedNames`, `packages/protocol/src/delegated.ts`, called from `agents/requester/src/child-runner.ts`) and resolves it by ENS at a pinned block |
| D2: "to fetch the prices" | The sub-worker's one call is the `eth-snapshot` call (rehearsal 1; record 39ca). The task text asks the worker to do this (`live/src/hire.ts`) |
| D2: "gives the sub-worker part of the budget, and pays for its call" | `README.md` (variant D: a budget carved out of the worker's; the requester runs and pays the sub-worker's calls). Rehearsal 1: 0.011 of the hire's 0.03 and of the sub-worker's 0.012 |
| E3: "One paid call, requested by the sub-worker" | Rehearsal 1: 1 call reserved in the whole hire, verified, as call 1 of the sub-worker's task; none by the worker |
| E3: "the requester checked the proof" | Rehearsal 1: `requester: call 1 VERIFIED`; `packages/toolkit/README.md` |
| E3: "Both prices in the answer appear in that response." | Rehearsal 1: 2 values submitted and matched (mark price 1396.6, previous day price 1599.3); one sentence of the answer, the worker's own conclusion, not checked. **Take-dependent slot: "both" and "prices" are compared with the take** |
| E3, on screen only: the audit | Rehearsal 1: `audit_task`, 0 disagreements. Not spoken; it stays in the agent's summary on screen |
| E4: "Each worker signs its answer, and the requester checks the signature against the worker's ENS record." | `agents/requester/src/hire.ts` (acceptance and answer checked against `worker.address`, the address record resolved for the hire), `child-runner.ts` (the same for the sub-worker); `specs/delegated-d.md` DH-7 |
| E4: "You can check a public signature with one command." | The page of record 39ca, "Check the signatures yourself": `cast wallet verify` checks one signature against the signing address recorded in the hire. Output not yet run: slot |
| S9: "in this demo, I run every party" | `README.md` ("Independent parties on the demo": SubEtha runs the witness, both workers and the sponsored requester of `/hire`); the requester on the Mac is the speaker's own |
| S10: "Our Router and its proof method existed before." | `README.md` ("What existed before the hackathon and what is new": the Router, its zkTLS private purchase and Verifier, the zkTLS `delivery` binary; also pre-existing and not named in speech: the SubEtha protocol and the vendored Router client. Card F10 and the README carry the full list) |
| S10: "New: the witness server built on them, the requester, workers found by ENS, sub-workers, and the npm toolkit." | Same README table: the witness gateway and TLS executor runner (new) on top of the Router and its zkTLS (pre-existing); the mandate, policy check, ledger, verdicts and the toolkit `poc` (the requester); the worker service and its ENS names; the sub-worker design; the toolkit on npm. The line lists new things and no longer says "everything else" |
| S11: "No wallet needed." (the page's requester pays with the team's test funds; no longer spoken) | `README.md` ("Three ways in": the requester there is sponsored by SubEtha with test funds); the page's requester label "Sponsored requester; team test funds" |

## Scenes

Times are planned, at 1.95 words per second with 2 s between scenes. Clip names are those of the fifth draft's shot
list (below, with the changes). `⟦…⟧` marks the one slot no rehearsal has filled.

| ID | Time | Picture | On screen | Line |
|---|---|---|---|---|
| S1 | 0:00–0:18 | card F1 | The problem card (text above) | AI agents now hire other agents. You give one a task and a budget for a paid API. It returns an answer, and says it used the API. Did it? Or did it answer from memory? |
| S2 | 0:20–0:36 | clip H1 + captions | `/hire/155cf60c…`: the hired worker's card, then the copy's card with the page's label; the same words; 6 of 6 against 0 of 6; the two captions | Here is a worker's answer, and a copy of it with no paid call behind it. The words are identical. From the answer alone, you cannot tell which is which. |
| S3 | 0:38–1:02 | card F2 | The promise card (text above) | Proof of Call lets you tell. The worker never calls the API itself. It asks. A program on your own machine, the requester, pays. SubEtha's witness, a server, makes the call and proves what was sent and received. So the record is yours, not the worker's word. |
| E1 | 1:04–1:28 | clip C, part 1 | Claude Code on the Mac: `resolve_worker` → chain, block, address, MCP endpoint; `create_mandate` summary (eth-snapshot only, 0.03 test USDC in total, 2 calls); `hire_worker` → task id | This is my agent, Claude Code. It finds a worker, an LLM agent, by its ENS name. The name says where to connect, and which key must sign the answer. My agent sets a budget, allows one paid API for ETH prices, and hires the worker. |
| D1 | 1:30–1:48 | clip C, part 1, and D | Claude Code is closed (the left window shows the shell prompt); the right terminal (`poc serve`, the requester) keeps printing: `hire seq 1: child c-… bound`, then the five `disclosure:` lines | Now I close my agent. The job keeps going, because the requester is still running on my Mac. A plain program, not an LLM. It checks every request against the budget, and it signs my payments. |
| D2 | 1:50–2:08 | clip D | The requester's terminal: `call 1 execution started`, (the quiet wait is cut), `call 1 VERIFIED`, `hire seq 1: child c-… ended (answered)` | The worker asks for a second worker, a simple script, by its ENS name, to fetch the prices. The requester checks that name, gives the sub-worker part of the budget, and pays for its call. |
| E3 | 2:10–2:28 | clip C, part 2 | Claude Code reopened: the agent's summary: 1 call, verified, for `worker-01.subetha-agents.eth`; 0.011 of 0.03 and of 0.012; 2 of 2 values matched, with the two prices; **the audit line (0 disagreements) stays on screen, not spoken** | I open my agent, and it reads the requester's record. One paid call, requested by the sub-worker. The witness proved it, and the requester checked the proof. Both prices in the answer appear in that response. |
| E4 | 2:30–2:43 | clip C part 2 (held), then N1, N2 | First sentence: the agent's summary line on the signatures. Second sentence: the public page of record 39ca (address bar in frame), "Check the signatures yourself", then a terminal where one `cast wallet verify` line prints ⟦"Validation succeeded. Address 0x3b20…9Bb3 signed this message."⟧ | Each worker signs its answer, and the requester checks the signature against the worker's ENS record. You can check a public signature with one command. |
| S9 | 2:45–3:14 | card F9 | Checked / trusted, not checked; footer: in this demo SubEtha runs every party | What do you trust? SubEtha. Its witness makes the call, so it sees the request and the response in plain text. And in this demo, I run every party. What do you not have to trust? The worker's word. The requester checks the proof and keeps the record. It does not judge whether the answer is right. |
| S10 | 3:16–3:32 | card F10 | Existed before / built during the event | I'm the founder of SubEtha. Our Router and its proof method existed before. New: the witness server built on them, the requester, workers found by ENS, sub-workers, and the npm toolkit. |
| S11 | 3:34–3:49 | clips P, F, T | `/hire`: type the name, Resolve (Hire is not pressed); the finished hire 39ca: VERIFIED badge, whole-hire line, budget tree; a terminal with `npm install -g @subetha/proof-of-call` | Try it at demo dot subethalabs dot com slash hire. No wallet needed. Or install the toolkit, Proof of Call, from npm. Hire an agent. Keep your own record. |

Word count: 408 words. At 1.95 words per second that is 209.2 s of speech; with ten pauses of 2 s, 229.2 s:
**about 3:49**, inside the 3:50 bound (409 words) and the 4:00 limit, with one word to spare.

Two cuts were applied to get there (decided 2026-12-05): S11 lost ": the test funds are ours" (the page itself
says its requester is sponsored with team test funds, and S9 says the speaker runs every party); S10 lost "in this
hackathon" ("existed before" and the card's two headings keep the contrast).

**Cut order if the read runs long** (each step a whole sentence or clause; stop as soon as it fits):

1. S1: "Or did it answer from memory?" (6 words; "Did it?" carries the question).
2. E1: ", an LLM agent," (3 words; the public page's operator note still says what the worker is).
3. S10: "workers found by ENS, sub-workers," (5 words; the card lists them).
4. S11: "No wallet needed." (3 words; the picture shows a hire page with no wallet prompt).
5. E4's second sentence, with clips N1 and N2 shortened to a 4-second picture under S9's first words (8 words and
   nothing else lost: the page stays on screen).

Never cut: S2 and S3 whole; "not an LLM"; and in S9 "it sees the request and the response in plain text", "in this
demo, I run every party", "It does not judge whether the answer is right".

## Where the lines differ from the coordinator's final wording

One phrase:

| Scene | Given | Here | Why |
|---|---|---|---|
| E1 | "allows one paid API, an ETH price feed, and hires the worker" | "allows one paid API for ETH prices, and hires the worker" | "Feed" suggests a stream of prices. The API is one paid request that returns a snapshot (mark price, previous day price, 24h change). "For ETH prices" is true, sets up "the prices" in D2 and E3 the same way, and is one word shorter |

Everything else is as given. The five points asked to be verified hold (sources table above): "which key must
sign the answer" (acceptance and answer are both signed with that key); D2's name and the requester's check of it;
E3's "both prices" as a take-dependent slot, with the audit kept on screen; S10's "the witness server built on them"
and "the requester". S11's "the test funds are ours" also held, and was then cut for length, as was S10's "in this
hackathon".

## Notes on single lines

- **S2.** A worker's answer and a copy of it. Never "two workers", never "a worker that ran the task without
  calling", never "it answered from memory".
- **S3 and E3, "proves" / "proved".** True for someone who trusts SubEtha's witness; S9 says who is trusted.
- **D2.** The task text asks the worker to get a sub-worker; the line says what the worker does, not that it
  decided to.
- **E3.** Nothing about the chain is said (a nested `get_result` gives no explorer link for the sub-worker's
  call). "Both prices" is about two values; a sentence without such a value is not checked, and S9 says the
  requester does not judge the answer.
- **E4.** The first sentence is about every hire; the second about a hire on the public page. The command checks a
  signature against the recorded signing address; the page's separate ENS line reads that address from the name.
- **S9** is the only trust scene.

The fifth draft's sections "What the code does differently from the brief" and "Not to be said" apply unchanged
(never "trustless", "proves the answer is correct", "verified identity", delegate/delegation, `worker-01` as an AI,
the requester's LLM seeing decrypted responses, limits in more than one scene, "SubEtha v2"). Added for this draft:

- Do not call the no-call copy a worker that ran the task, a second worker, or an independent agent. It is a copy
  of the hired worker's answer, made by the demo, with no paid call behind it.
- The words listed under "One name for each actor" as not spoken.
- No number or trend after "AI agents now hire other agents".
- Not "you pay" or "your agent pays" for an API call (the requester pays); not "the worker calls the API" (it asks).
- Not "everything else is new" (S10 lists what is new; other things also predate the hackathon).

## Shot list: changes from the fifth draft

The clips are the fifth draft's (its shot list holds, with its screen care). What changes:

| Clip | Change |
|---|---|
| card F1 | New. Scene S1 |
| H1 | Now scene S2. The right-hand card's own label must be readable. Two captions added in editing: "Same words. Only one has a paid call behind it." and, over the right-hand card, "A copy made by this demo: same words, no paid call". Same page, same stop above the disclosures section |
| card F2 | The promise card, four boxes (the worker asks, the requester pays, SubEtha's witness makes the call and proves it, the record is yours). Scene S3 |
| C, part 1 | Scenes E1 (find, budget, hire: one scene) and D1 (the close) |
| C, part 2 | Scene E3, with the audit line kept on screen, and held for the first sentence of E4 (the agent's line on the signatures of both workers) |
| N1, N2 | The second sentence of E4 |
| card F10 | "Existed before": the SubEtha Router; its proof method (zkTLS). "Built during the event": the requester, the witness server (built on the Router and its proof method), workers found by ENS, sub-workers, the `/hire` page, the toolkit on npm |
| D, P, F, T, card F9 | Unchanged; scenes D1–D2, S11, S9. F9's footer already reads "In this demo, SubEtha runs every party: the witness, both workers and the requester." |

## Before this can be recorded

1. The length is settled: 408 words, about 3:49.
2. The owner approves this draft: the opening (S1–S3), the promise, the lines, the four cards.
3. Toolkit 0.1.2 is published on npm. Preparation on the Mac as in RECORDING.ja.md.
4. The payment scope is written into REHEARSAL.md before any paid take.
5. Rehearsal 1 (headless, 0.1.1) still holds for E1, D1, D2, E3 and E4's first sentence; see REHEARSAL.md, "Sixth
   draft: what the rehearsal results cover". Still to rehearse on the owner's Mac with 0.1.2 and the interactive
   Claude Code: the screen of clips C and D, clip N2 (the last slot), clip T, the `jq` fallback lines.
6. The script is marked final. Only then the voice.
