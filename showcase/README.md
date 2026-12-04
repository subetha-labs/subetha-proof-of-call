# showcase/

Pinned records for the demo page: five agent-mode tasks run on the Base Sepolia testnet on 2026-12-04, each kept as
`record.json` (what the page reads) and `report.html` (the requester's task report). They are **records of past
runs**, arranged to show one thing each. Nothing here is live, and the prices in them are not current.

Concept and copy: [`specs/demo-concept.md`](../specs/demo-concept.md). Page prototype:
`live/public/showcase.html` (open it as a file; it makes no request).

| Record | Shows | Paid calls | Spent (atomic) |
|---|---|---|---|
| [`pair-call-verified/`](pair-call-verified/) | Half of the controlled pair: the answer, with the paid call made and verified | 1 verified | 11000 |
| [`pair-no-proof-bundle/`](pair-no-proof-bundle/) | The other half: the same answer text, the call paid for and never run. "Payment recorded. Call not verified." | 1 not verified | 11000 |
| [`two-calls-quotes/`](two-calls-quotes/) | Two verified calls and five matched quotes, one of them inside a sentence that is false on purpose | 2 verified | 22000 |
| [`ledger-shows-two/`](ledger-shows-two/) | The answer speaks of one call; the requester's list has two | 2 verified | 13000 |
| [`refused-before-payment/`](refused-before-payment/) | A request for an API outside the mandate, refused before anything was signed | 0 | 0 |

Six purchases, 57,000 atomic (0.057 test USDC) in total. Payment ids and transaction hashes are in each record and
in each folder's README. Chain finality was not checked.

## What was arranged

- The worker is a script, not a language model (`tools/worker-driver.ts`). Its **wording is fixed** per scenario;
  the **values come from the responses** of the run.
- The pair: Worker B's answer is Worker A's `answer.json`, word for word. B asked for the same paid call, was paid
  for it, and did not run it. The values B hands in are therefore those of A's earlier run.
- `two-calls-quotes`: the last claim states the opposite direction of the price move on purpose, around a value
  that is really in the response. `record.json` carries a demonstrator's note for that claim (`annotations`).
- `ledger-shows-two`: the worker neither mentions its second call in its answer nor in its own trace.

The requester's side is the unchanged agent-mode flow (`requester mandate / agent-task / serve-task`): the policy
check, the payment, the Verifier, the requester's own decryption and the task verdict are what they are in any run.

## A record holds

The task, the mandate, the worker's answer and trace, the requester's task verdict, the event types of the
requester's ledger with their times, and, for verified calls only, the response body the requester decrypted. No
key, token, payment header, order value or local path: fields are picked one by one, and writing fails if a
forbidden pattern is found (`tools/record.ts`).

## Regenerate

Reports and the page's data are derived files:

```bash
npx tsx showcase/tools/record.ts render        # report.html again from each record.json, with the current renderer
npx tsx showcase/tools/build-data.ts           # live/public/showcase-data.js from the records
npx vitest run tests/showcase.test.ts          # records clean, reports and data up to date, page rules
```

New runs spend testnet funds and need the requester's environment of `demo/README.md` (Router, principal, token,
payer key, lab binary, SRS). Write the payment scope down first; the unverified half of the pair holds a Router
session for 180 seconds, so run it last.

```bash
showcase/tools/run-one.sh pair-called   <run-dir>/pair-called   "Report the ETH mark price, the previous day price and the one-day change in percent."
showcase/tools/run-one.sh two-calls     <run-dir>/two-calls     "Report the ETH and SOL mark prices and one-day changes in percent, and say which had the larger move."
showcase/tools/run-one.sh one-mentioned <run-dir>/one-mentioned "Report the ETH mark price."
showcase/tools/run-one.sh refused       <run-dir>/refused       "Report the ETH mark price."
showcase/tools/run-one.sh pair-no-proof <run-dir>/pair-no-proof "Report the ETH mark price, the previous day price and the one-day change in percent." <run-dir>/pair-called/handoff/answer.json
npx tsx showcase/tools/record.ts collect --home <run-dir>/<name>/requester --handoff <run-dir>/<name>/handoff --slug <slug> --title "…" --note "…"
```

`<run-dir>` must be outside the repository: it holds the requester's private files.

## Fresh-eye check of the prototype (2026-12-04, by the author — not yet by another person)

Question: after 30 seconds on the first screen with the evidence revealed, what does the blue "Call verified" mark
promise?

- What the screen says at that point: "The worker returned a proof bundle. The Router's Verifier had witnessed the
  call…", then "This says the call happened and the quoted values are in its response. It does not say the answer
  is right.", and under the cards "Call verification trusts the Router as witness. Answer correctness is not
  checked."
- Expected reading: "A proved it made the API call; B did not." That is the intended one.
- Remaining pull towards "A's answer is right": the two answers are identical and A's quotes match, so a reader may
  still conclude "A's numbers are right". They are right *as of that response*; that is what "Quote matched" means.
  What the page must not suggest is that the worker's sentences are true, which is why the two-call example carries
  a sentence that is false and still matched.
- First version failed this check in one place: the evidence panel ended with "3 of 3 submitted quotes matched" and
  nothing after it. The limit sentence was added to both panels.

This is the author's own reading. It has to be repeated with someone who has not seen the project before the video
is recorded (`specs/demo-concept.md` section 8).

## Integration (not done on this branch)

The prototype touches only new files. To make it the demo's first screen:

| File | Change |
|---|---|
| `live/src/server.ts` | Serve `showcase.html`/`.css`/`.js`/`showcase-data.js` (decide: showcase becomes `/` and the current run form moves to `/run`, or showcase lives at `/showcase`). Serve each record at `/showcase/<slug>` (JSON) and `/showcase/<slug>/report` (HTML). The page has no inline script or style, so the existing content security policy holds. |
| `live/public/showcase.html` | Set `data-report-base` to the served record path, `data-fresh-run-href` to the run form, and `data-mcp-origin` to the public origin (or let the server fill it: the script falls back to `window.location.origin` when the attribute is empty). |
| `live/public/index.html`, `app.js` | Take the masthead, the three marks and the limit sentences; the run form keeps its function. The verified/not-verified result should use the same marks (*Call verified*, *Payment recorded*) and no green. |
| `agents/requester/src/task-report.ts` | Answer and evidence first, mandate after; the matched literal marked inside the answer text; *Call verified* and *Quote matched* as separate marks; the headline and the "Not checked" notice stay as they are at `4c0acd8`; the demonstrator's note when a record has `annotations` (a new optional input of the renderer). Then `record.ts render` rewrites the five reports. |
| `agents/requester/src/report.ts` | The same marks and palette for the single-call report (its `STYLE` is shared). |
| `live/src/guide.ts` (`/llms.txt`, `/api`) | Name the pinned records with their JSON and report URLs; state "recorded example / fresh run / who is trusted"; add the three boundary experiments. |
| `live/src/mcp.ts` | The tested prompt on the page asks the agent to request an API outside the mandate first; make sure the tool descriptions make that possible. |
| `README.md`, `demo/VIDEO-SCRIPT-agent-mode.draft.md` | Descriptor and headline; the beat sheet of `specs/demo-concept.md` section 6. |
| `tsconfig.json` | Add `showcase/tools` to `include` (the files type-check today when named on the command line). |

The verdicts in the records were decided again offline (`requester verify-task`, which asks nobody) with the
requester code of `agent-mode` at `4c0acd8`, after its review fixes; the runs themselves were made with the tools
one revision earlier. The reports carry that revision's headline ("All N submitted quotes matched proven API
responses" and its variants) and its "Not checked" notice; the page prints the same headline, word for word.
