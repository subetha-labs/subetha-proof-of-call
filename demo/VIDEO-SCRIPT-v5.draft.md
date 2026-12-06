**Superseded by the sixth draft, [VIDEO-SCRIPT-v6.draft.md](VIDEO-SCRIPT-v6.draft.md) (2026-12-05): same facts and clips, a new opening and order. Kept for comparison; its sources table, "What the code does differently" and "Not to be said" are still referred to.**

# Demo video, fifth draft: hire by ENS name, a sub-worker, and the requester's own record

Status: **draft, not approved; nothing recorded.** Written 2026-12-05 for the recording of 2026-12-06 14:00–18:00
JST. It replaces the fourth draft ([VIDEO-SCRIPT-ens-witness.draft.md](VIDEO-SCRIPT-ens-witness.draft.md)), which
stays in the repository unchanged below its first line. One cut only. Hard limit 4:00; planned 3:45.

Rehearsal 1 of clips C and D was run on 2026-12-05 (headless Claude Code, toolkit 0.1.1); its record is in
[video/REHEARSAL.md](video/REHEARSAL.md), "Fifth draft rehearsal 1". The lines of E2, D1, D2 and E3 hold against it.
Not rehearsed yet: the interactive Claude Code screen, clips N2 and T, the `jq` fallback lines, and toolkit 0.1.2.

Story in one line: *Your agent hires another agent by its ENS name, with a budget and a list of paid APIs; the hired
worker may hire one sub-worker; a requester program on your own machine pays and checks every call; afterwards your
agent reads its own record of what was paid and what really happened.*

The lines to read are in [video/NARRATION-v5.md](video/NARRATION-v5.md) (build.py format, the same text as the table
below, with a Japanese gloss). The recording steps are in [video/RECORDING.ja.md](video/RECORDING.ja.md).

What the three blind judge tests complained about, and where this draft answers it:

| Complaint | Answer |
|---|---|
| Jargon before explanation | "mandate" is introduced as "the terms" (E2); the requester as "a program on my Mac" (D1); zkTLS only after "on SubEtha's witness" (E3). Router, executor, Verifier, proxy mode and variant D are never spoken |
| "Why zkTLS if I must trust SubEtha anyway?" | S9, once: you trust SubEtha as the witness, and what you gain is that you no longer take the worker's word |
| Are the workers LLMs? | E1: `research` is an LLM agent the author runs. D2: the sub-worker is a plain script. D1: the requester program is not an LLM |

## Sources of every fact said or shown

"Record 39ca" is the public answer of `GET https://demo.subethalabs.com/api/hire/39ca7ae45f03e9a002da51f1`, read on
2026-12-05 (the page is `https://demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1`).

| Fact | Source |
|---|---|
| S1: the hired worker and the labelled no-call worker handed in the same answer word for word; the hired one made 1 paid call (verified) and matches 6 of 6 quotes, the other made no call and matches 0 of 6 | `evidence/witness-hire-20261204T1801Z.md`; live at `https://demo.subethalabs.com/hire/155cf60c4d34e70a4af7dfa7` (its API answer read 2026-12-05: `summary.paidCalls` 1, `matchedQuotes` 6 of 6; `contrast.calls` empty, every contrast claim `call_unknown`) |
| `research.subetha-agents.eth` resolves on Sepolia to the address `0x3b20…9Bb3` (the worker's signing address) and an MCP endpoint, read at one pinned block | `README.md` ("How it fits together"), `specs/ens-registration.md`, `evidence/witness-t7-20261204T174746Z.md`, record 39ca (`hire.worker`) |
| `research.subetha-agents.eth` is an LLM agent (Anthropic Claude through the API); `worker-01.subetha-agents.eth` is a deterministic script; SubEtha runs both. This is the operator's statement; a requester cannot check it | `README.md` ("Three ways in" item 1; "What this does and does not prove"; "Status of each piece", row "Which worker program ran"); record 39ca (`operatorNote` of each worker) |
| The worker must sign its acceptance with the resolved address before anything is paid | `packages/toolkit/README.md` (tool `hire_worker`, `task_status`); record 39ca (`hire.steps`, step `challenge_signed`) |
| `poc serve` is the requester as a long-running program on the user's own machine, not an LLM; it checks each request against the mandate and signs each payment with the user's key; closing the agent's session does not stop a hire | `README.md` ("Sub-workers (variant D)"); `packages/toolkit/README.md` ("`poc serve`: the requester as a service", "Restarting `poc mcp`"); `packages/toolkit/src/mcp.ts` (`runMcp`: with a running `poc serve`, `poc mcp` is only its front end) |
| A hired worker can ask the requester to hire one sub-worker by ENS name; the requester resolves it, pays and verifies its calls itself, and checks the sub-worker's budget and every ancestor's before each signature | `README.md` ("Sub-workers (variant D)"); `specs/delegated-d.md` (DH-5, DH-7); `agents/requester-mcp/src/tools.ts` (`hire_worker`, argument `delegated`) |
| A real nested hire from `poc serve` on the owner's Mac after the starting program had exited: sub-worker's call verified, `poc audit` 0 disagreements, about 36 s | `evidence/delegated-d-real-20261204T214337Z.md`. **Not the planned take:** it was started with `poc serve submit`, both workers ran deterministic programs, the API was `hello` |
| Expected result of the planned take (one API `eth-snapshot`, nested): 1 paid call, made by the sub-worker and verified; the hired worker makes none of its own; 0.011 test USDC (0.010 to the API + 0.001 Router fee); the LLM's answer cites the sub-worker's call, 2 of 2 quotes matched | Record 39ca (`hire.summary.wholeHire`, `delegated.tree`, `delegated.children[0].calls[0].policy`, `hire.claims`). A record of the public page, not of the owner's Mac |
| The same from `poc serve` and Claude Code with the recording prompts: 1 call reserved in the whole hire, verified, made by `worker-01.subetha-agents.eth`; none by `research`; 0.011 of 0.03 test USDC and 0.011 of the sub-worker's 0.012; 2 of 2 quotes matched, one sentence of the answer not checked; audit 0 disagreements; mandate "eth-snapshot only, up to 0.012 test USDC per call, 0.03 test USDC in total, 2 calls" | `demo/video/REHEARSAL.md`, "Fifth draft rehearsal 1" (2026-12-05, toolkit 0.1.1, headless Claude Code). **A rehearsal, not the take: the checklist compares these words with the take that is used** |
| A nested hire takes about 35–45 s | `demo/video/REHEARSAL.md`, rehearsal 1 (39 s from accepted to ended; 32 s of it after Claude Code was closed; 26 s quiet before `VERIFIED`); `evidence/delegated-d-real-20261204T214337Z.md` (36 s) |
| The `poc serve` lines of a nested hire: `request hire_worker: accepted task-…`, `hire seq 1: child c-… bound`, five `disclosure:` lines, `call 1 execution started`, `call 1 VERIFIED`, `child c-… ended (answered)` | `demo/video/REHEARSAL.md`, rehearsal 1; the text of the five lines for a witness hire in toolkit 0.1.2: `agents/requester/src/plan-call.ts` (`WITNESS_DISCLOSURES`). **Not yet seen on screen with 0.1.2** |
| `hello` costs 0.002 test USDC a call (not used in this script) | `evidence/witness-hire-nested-20261205T0019Z.md` |
| E4: `cast wallet verify` checks the published signature of the worker's answer against the signing address recorded in the hire's JSON (`hire.signedTexts.signer`) and prints "Validation succeeded. Address 0x3b20…9Bb3 signed this message." It does not by itself show that this address is the ENS name's record; the page prints a separate one-line ENS read of the name's address for that | The commands are on the page of record 39ca under "Check the signatures yourself" (`independentCheck.cast`; the ENS read: `independentCheck.ens`); `README.md` ("Check it yourself"). **The output line has not been run by the author of this draft: slot** |
| S9: what a verified call and a matched quote mean; SubEtha is the only witness and sees request and response in plaintext; the answer's correctness is not checked; the ENS signature shows which key signed; on the demo SubEtha runs the witness, both workers and the sponsored requester of `/hire` (and the requester on the Mac is the founder's own) | `README.md` ("What this does and does not prove", item "Independent parties on the demo"); `packages/toolkit/README.md` ("Trust statement") |
| S10: the SubEtha Router and its zkTLS private purchase existed before; this repository's code, the witness, the ENS names, `/hire`, `poc serve` and the toolkit were built during the hackathon | `README.md` ("What existed before the hackathon and what is new"); `docs/HACKATHON.md` |
| The toolkit is on npm as `@subetha/proof-of-call` (the recording uses 0.1.2) with a prebuilt zkTLS binary for macOS arm64 and Linux arm64 | `README.md` ("Status of each piece", row "Toolkit on npm"; "Run it yourself"); `packages/toolkit/README.md` ("Install") |
| `/hire` needs no wallet; a finished hire shows a VERIFIED badge (rule: ended done, at least one reserved call, every reserved call of the worker and its sub-workers verified by the requester, records present and consistent), the whole-hire line, the budget tree, each worker's operator note | `README.md` ("Three ways in", "Sub-workers (variant D)"); record 39ca (`verification.rule`, `hire.summary.wholeHire`, `delegated.tree`) |

## Scenes

Times are planned, at 1.95 words per second with 2 s between scenes (the fourth draft's method). Clip names refer
to the shot list. `⟦…⟧` marks a slot not yet filled by a rehearsal (one is left: the output line of E4). The words of
E3 that depend on the take ("one paid call, made by the sub-worker", "Every quoted value matches", "zero
disagreements") were confirmed by rehearsal 1 and are written plainly; they are changed if the take differs.

| ID | Time | Clip | On screen | Line |
|---|---|---|---|---|
| S1 | 0:00–0:13 | H1 | `/hire/155cf60c…`: the hired worker's card and the no-call worker's card, the same answer; 6 of 6 quotes matched against 0 of 6 | These two agents handed in the same answer. Only one of them made the paid API call behind it. The answer alone cannot tell you which. |
| S2 | 0:15–0:31 | card F2 | Card: ENS name → mandate → own record | With Proof of Call, your agent hires a worker by its ENS name. You set its budget and the paid APIs it may use. Afterwards, your agent checks its own record. |
| E1 | 0:33–0:50 | C (part 1) | Claude Code on the Mac: `resolve_worker` for `research.subetha-agents.eth` → chain, block, address, MCP endpoint | My agent, Claude Code, starts from a name: research dot subetha-agents dot eth. That is an LLM agent I run. ENS tells my agent where to connect, and which address must sign. |
| E2 | 0:52–1:09 | C (part 1) | `create_mandate` summary (one API, 2 calls, 0.03); `hire_worker` with the sub-worker option → task id | It writes the terms, called a mandate: one paid API, at most two calls, three cents of test USDC. Then it hires the worker, who must sign with that address before any payment. |
| D1 | 1:11–1:29 | C (part 1), D | Claude Code is closed (the window shows the shell prompt); the `poc serve` terminal keeps printing: `hire seq 1: child c-… bound`, then the five `disclosure:` lines (no refund; the outcome can be unknown; the witness's Verifier connects to the Provider and relays ciphertext between the witness's executor and the Provider, so the witness and its network path are trusted; the witness's executor reads the request and the plaintext response, the worker receives nothing during the session and the response only afterwards, once the requester has verified the proof and decrypted its own copy; the witness holds the payment header for this one call, the worker never receives it) | Now I close my agent. The work goes on. The requester is a program on my Mac, poc serve. Not an LLM. It checks each request against the mandate, and signs each payment with my key. |
| D2 | 1:31–1:46 | D | `poc serve` log: `call 1 execution started`, (the quiet wait is cut), `call 1 VERIFIED`, `hire seq 1: child c-… ended (answered)` | The worker asks my requester to hire a sub-worker, a plain script, by ENS name. My requester pays for the sub-worker's call, and checks both budgets before every signature. |
| E3 | 1:48–2:10 | C (part 2) | Claude Code reopened: `get_result` summary (the sub-worker's call `verified`, quotes `backed`, budget tree), then `audit_task` → disagreements 0 | I open my agent again. It reads the requester's record: one paid call, made by the sub-worker, on SubEtha's witness. My Mac checked the zkTLS proof. Every quoted value matches the verified response. The audit re-checks it all from saved files: zero disagreements. |
| E4 | 2:12–2:20 | N1, N2 | The public page of record 39ca (the address bar with `demo.subethalabs.com/hire/…` in frame), panel "Check the signatures yourself": the `cast wallet verify` lines and, below them, the page's one-line ENS read of the name's address; then a terminal: one `cast wallet verify` line prints ⟦"Validation succeeded. Address 0x3b20…9Bb3 signed this message."⟧ | Anyone can check this public signature. One command checks it against the recorded signing address. |
| S9 | 2:22–2:57 | card F9 | Card: checked / trusted, not checked; footer: in this demo SubEtha runs every party | What is checked? A paid call really happened, and each matched quote is a value in its verified response. Not that the answer is right. What is trusted? SubEtha. It runs the witness and sees requests and responses in plain text. And in this demo, I run every party. But you do not have to take the worker's word: your own software checks the proof and keeps the record. |
| S10 | 2:59–3:21 | card F10 | Card: existed before / built during the event | I'm the founder of SubEtha. The Router and its zkTLS private purchase existed before. In the hackathon I built the rest. The mandate and the record. The public witness and ENS-named workers. Sub-workers with poc serve, the hire page, and the npm toolkit. |
| S11 | 3:23–3:45 | P, F, T | `/hire`: type the name, Resolve, the records appear (Hire is not pressed); cut to the finished nested hire 39ca: VERIFIED badge, whole-hire line, budget tree; then a terminal with `npm install -g @subetha/proof-of-call` | Try it at demo dot subethalabs dot com slash hire. No wallet needed: type the name, resolve, hire. A finished hire shows its badge, calls and budget tree. Or install the toolkit from npm. Hire out the work. Keep your own record. |

Word count: 399 words. At 1.95 words per second that is 204.6 s of speech; with ten pauses of 2 s, 224.6 s:
**about 3:45**, at the 3:45 target, inside the 3:50 bound set after the independent review and the 4:00 limit. If the read runs long, cut in this order: the last two
sentences of S11 ("Hire out the work. Keep your own record."), then "The work goes on." in D1, then "the hire page"
in S10.

Notes on single lines:

- **E1, "an LLM agent I run".** Decided: keep. SubEtha operates both demonstration workers, and the speaker is
  SubEtha's founder. Saying so here also tells the viewer the worker is not an independent party; card F9 says in
  writing that in this demo SubEtha runs every party, and S9 says it aloud ("in this demo, I run every party").
- **E2, "three cents of test USDC".** Decided: keep, with the gloss in the narration sheet. The mandate's total is
  `30000` atomic = 0.03 test USDC. "Three cents" is easier to read aloud than "zero point zero three"; the screen
  shows the exact figure.
- **D1, the five `disclosure:` lines.** They come on screen a few seconds after Claude Code is closed and say, in the
  requester program's own words, what the witness sees and holds. They may stay in frame: they show the "what is
  trusted" point before S9 says it. The voice does not read them and D1's line is unchanged.
- **E3, "Every quoted value matches".** About the quoted values only. In rehearsal 1 one sentence of the worker's
  answer (its own conclusion) was not checked; the line must never grow into a statement about the whole answer.
- **E2 states the signing rule only.** Whether the acceptance check is on screen (`valid`) depends on the take; the
  line does not say it was seen.
- **D2, "asks my requester to hire a sub-worker".** In this take the task text tells the worker to do so (the same
  text the `/hire` page gives a nested hire). The line says what the worker does, not that it decided to. The
  `poc serve` log shows the sub-worker bound, its call started and verified, and its end; it has no line for the ENS lookup or
  the budget check, so those two statements rest on the design (sources above), not on the picture.
- **E3, "on SubEtha's witness".** The call's TLS session runs on the witness; "watched by" would be weaker and
  "made by the sub-worker" alone would be wrong (the sub-worker asks, the requester pays, the witness runs the call).
- **E3 says nothing about the chain.** For a nested hire `get_result` gives the sub-worker's call a `paymentId` but
  no explorer links (see "What the code does differently" below). The transactions are shown in S11 on the public
  page instead (clip F), silently.
- **E4 is about record 39ca (the public page), not about the Mac's hire.** Decided: fine, as long as nothing implies
  it is the hire just made on the Mac. A hire made with `poc` has no public page. The line says "this public
  signature", the picture changes from the terminal to the browser with the page's address in frame, and no word
  ties the two hires together.
- **E4 claims only what the command checks.** `cast wallet verify` checks the published signature against the
  signing address recorded in the hire's JSON. It does not establish that this address is the ENS name's record.
  The page prints a separate one-line ENS read for that (`independentCheck.ens`), which may be visible in clip N1;
  the voice does not say the `cast` line proves the ENS link.
- **S9 carries the fourth draft's S6.** "Each matched quote is a value in its verified response. Not that the answer
  is right." It also says once, aloud, that SubEtha sees requests and responses in plain text and that in this demo
  the speaker runs every party: the witness, both workers, and the requester (the program on the Mac is the
  founder's own, and the public page's requester is SubEtha's). What zkTLS still buys is kept to one clause: you do
  not have to take the worker's word, because your own software checks the proof and keeps the record. The card
  adds the points the voice leaves out: the witness's network path to the API, and that the ENS signature shows
  which key signed and not who runs the agent.

## What the code does differently from the brief (read before the rehearsal)

1. **The worker hires a sub-worker only because the task text asks for it.** `hire_worker`'s `delegated` argument
   only allows it. The `/hire` page sends a fixed task text for nested hires (`live/src/hire.ts`); clip C must give
   the same text as the `task` argument (it is 417 characters; the limit is 500). It is in RECORDING.ja.md.
2. **"Exactly one paid call" is expected, not guaranteed.** With `maxCalls: 2` the LLM worker could also make one
   call of its own after the sub-worker's (at most 2 calls, 0.022 test USDC, inside the mandate). In rehearsal 1 it made none; the take is checked again.
3. **`get_result` of a nested hire: the root figures are the root's own ledger.** `spent` carries
   `scope: "root_ledger_only"` and `summary` counts the hired worker's own calls (expected 0). The whole hire is
   under `delegated.tree` and `delegated.children[]`. The recording prompt tells the agent where to read; without
   that it may report "nothing spent".
4. **No explorer links for a sub-worker's call in `get_result`** (`delegatedResultView` in
   `agents/requester-mcp/src/core.ts`: `paymentId` only). The fourth draft's clip B (Basescan from `get_result`) is
   dropped.
5. **A reopened Claude Code does not know the task id.** There is no tool that lists tasks. Reopen with
   `claude --continue` (the same conversation), or paste the task id from the `poc serve` log.
6. **The spending ceiling of a data directory is 0.06 test USDC for all hires together by default, and a hire
   commits its mandate's whole total (0.03), which never comes back.** Two hires fill it; the third is refused
   `over_ceiling`. Decided: the recording day uses a fresh data directory (a short path, `--data-dir` on every
   `poc` command and on the MCP server's command), which holds two takes; a third take needs a second fresh
   directory. Raising `REQUESTER_MAX_TOTAL_ATOMIC` on the `poc serve` command is the alternative.
7. **`poc serve` prints paths.** Its first log line is `serving on <data directory>/serve.sock` (a home path; seen
   in rehearsal 1), and lock messages name files. Clear the terminal after start, before recording.
8. **`poc serve` prints five "disclosure" lines before each paid call.** With toolkit 0.1.2 they describe a
   witness hire and may stay in frame. Lines 3 to 5 read: "Proxy TLS mode: the witness's Verifier connects to the
   Provider and relays ciphertext between the witness's executor and the Provider; the claim trusts the witness and
   its network path to the Provider." "The witness's executor reads the API request and its plaintext response
   while it runs the session. The worker receives nothing during the session; it receives the response afterwards,
   once this requester has verified the proof and decrypted its own copy." "The witness holds the released payment
   header for this one call; the worker never receives it." They are
   long and wrap, so they push the other log lines up: the right terminal is framed for that (RECORDING.ja.md).
   Their on-screen form with 0.1.2 is checked in the next rehearsal.
9. **`poc audit <taskId>` on the command line prints an absolute `file` path** and, on an error, the data
   directory. As a fallback, show only its `disagreements` field (RECORDING.ja.md has the line).

## Not to be said (the fourth draft's list in full, and new)

- "trustless", "proves the answer is correct", "proves the worker is honest", "verified identity". SubEtha is the
  trusted witness and sees plaintext; say so once (S9), not on every scene.
- That a quote "came from" the API. Say it *is a value in a verified response* (or *matches a whole value*).
- That the requester **agent** (the language model) receives the decrypted response. The requester *program*
  verifies the proof and decrypts its own copy; the narration says "my Mac checked the zkTLS proof" and nothing
  about decryption.
- That the ENS name proves who operates the worker. It shows only which key signed the acceptance and the answer.
- "Same answer" for anything other than the `/hire` contrast pair (S1), where the no-call worker hands in the hired
  worker's answer word for word by construction.
- delegate / delegation / delegated (also not on cards or in on-screen captions the author adds). Use hire,
  requester, worker, sub-worker, mandate, budget. The tool argument is named `delegated` in the code and will be
  visible in Claude Code's tool call; that is the code's name and is not read aloud.
- A wrong-key refusal as something the video shows: no recorded run exists. E2 states the rule only.
- Any number of clip C that the take in the video does not show (rehearsal 1 confirmed the E3 words; the take is
  compared again).
- New: anything about the whole answer in E3. "Every quoted value matches" is about quoted values; a sentence
  without a quote is not checked.
- New: that `worker-01.subetha-agents.eth` is an AI or an agent that thinks. It is a script. `research` may be
  called an LLM agent.
- New: that anyone verified what runs behind a name. "An LLM agent I run" is the operator speaking.
- New: that SubEtha "only watches". It runs the call and sees request and response in plain text.
- New: "SubEtha v2", "we" for the builder. "I'm the founder of SubEtha."
- New: limits in more than one scene. S9 is the only trust scene; S11 and S10 add no caveats.
- New: Router, executor, Verifier, proxy mode, variant D, commander, MCP as spoken words. They may appear on
  screen.
- New: that the hire on the Mac and the hire on the public page are the same hire (E4, S11).
- New: that the payment of clip C is "on chain" or "settled" as a spoken claim (no link is on screen in clip C,
  and finality is not checked).

## Shot list

No clip shows: the funding key file or its content, the content of the Router access file, a home-directory path
(`/Users/…`), `get_result`'s absolute report path (`reportFileAbsolute`), environment variables, or another
browser tab. The public witness's shared access values are published in the README on purpose, but the file is
still not opened on camera.

| Clip | What | Where | Pays? | Screen care |
|---|---|---|---|---|
| H1 | Recorded hire 1: scroll from the hired worker's card to the no-call card | `https://demo.subethalabs.com/hire/155cf60c4d34e70a4af7dfa7` (public, paid on 2026-12-04) | no | stop the scroll above the disclosures section (it negates words the video does not say, such as "trustless"); crop it out if it enters the frame |
| C, part 1 | Claude Code with the `subetha-requester` MCP server (`poc mcp`, the front end of the running `poc serve`): `resolve_worker` → `list_providers` → `create_mandate` → `hire_worker` with the sub-worker option → task id; then Claude Code is closed | the owner's Mac, terminal 2 | yes: one nested hire; at most 2 paid calls, at most 0.03 test USDC (expected 1 call, 0.011) | start Claude Code from a directory whose prompt shows no user name; tool results stay collapsed; the prompt asks for short summaries and no file path (none was printed in rehearsal 1; the interactive screen is not rehearsed yet) |
| D | The `poc serve` terminal while the hire runs with Claude Code closed | the owner's Mac, terminal 1 | inside clip C's mandate | clear the screen after start (the first line holds the socket path); check the whole screen of the rehearsal for paths, keys, tokens before recording; the five `disclosure:` lines may stay in frame (toolkit 0.1.2) — make the terminal wide enough, or the font small enough, that `bound`, `call 1 execution started`, `call 1 VERIFIED` and `ended (answered)` are all still on screen after the five long lines wrap |
| C, part 2 | Claude Code reopened (`claude --continue`): `task_status` → `get_result` → `audit_task`, short summary | the owner's Mac, terminal 2 | no | never expand `get_result` (it holds `reportFileAbsolute`); the agent prints only the relative `reportFile`, or none |
| N1 | The finished nested hire's page, panel "Check the signatures yourself", the `cast wallet verify` lines visible | `https://demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1` | no | none |
| N2 | A terminal: the page's `curl … > hire.json` line (before recording), then one `cast wallet verify` line on camera, printing the validation line | the owner's Mac, an empty scratch directory | no | prompt without a user name; `hire.json` is public data |
| P | `/hire` start: type `research.subetha-agents.eth`, press Resolve, the records card appears. **Hire is not pressed** | `https://demo.subethalabs.com/hire` | no (Resolve is free) | none |
| F | The finished nested hire: VERIFIED badge, the whole-hire line ("1 verified call(s) · 1 by its sub-worker"), the budget tree in test USDC, the two operator notes ("LLM agent (Anthropic Claude via API)", "deterministic script, no model"), one transaction link | `https://demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1` | no | stop above the disclosures section, as in H1 |
| T | A terminal with one line: `npm install -g @subetha/proof-of-call` (typed or pasted; it may run, it changes nothing if already installed) | the owner's Mac | no | prompt without a user name; if it runs, npm's output shows no home path with a global install under the default prefix — check in the rehearsal |
| Cards | F2 (what it does), F9 (checked / trusted), F10 (existed before / built during the event) | `demo/video/cards.html`, rendered to `demo/video/cards/F2.png`, `F9.png`, `F10.png` | no | — |

## Before this can be recorded

1. The owner approves this draft (direction, lines, the three cards).
2. Toolkit 0.1.2 is published on npm. Preparation on the Mac as in RECORDING.ja.md: 0.1.2 from npm, a fresh data
   directory, the SRS, `poc setup` with `--child-names worker-01.subetha-agents.eth`.
3. The payment scope is written into REHEARSAL.md before any paid take: Base Sepolia test USDC only, the public
   witness, at most 2 paid calls per take, at most 0.03 test USDC per take.
4. Rehearsal 1 is done (headless, 0.1.1; clips C and D). Still to rehearse, on the owner's Mac with 0.1.2 and the
   interactive Claude Code: clip C with clip D on screen (tool calls collapsed, the five disclosure lines, the
   framing of the right terminal), clip N2 (it fills the last slot), clip T, the `jq` fallback lines. If a value
   differs, the line is changed, not the record.
5. That rehearsal's `poc serve` terminal and Claude Code screen are checked for paths, keys and tokens.
6. An independent review of the final lines against the rehearsal record and the sources above.
7. The script is marked final. Only then the voice.
8. The fresh-eye check of RECORDING.ja.md: someone who does not know the project watches S1 and the VERIFIED badge
   of clip F and says what the badge guarantees.
