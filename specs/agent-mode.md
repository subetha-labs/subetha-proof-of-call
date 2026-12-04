# Agent mode: a worker LLM, a set of allowed paid APIs, a verified call history

Status: branch `agent-mode`. Written before the implementation; the implementation notes at the end record what was
built and what was not.

Owner's request (2026-12-04): give an LLM a task and a set of allowed APIs, and get back the task result together
with a history of the APIs it used that is verified with zkTLS.

## 1. Requirements

- AM-1 The requester writes a mandate that names a **set** of paid APIs (each with its own upstream terms and Router
  profile), a per-call cap, a total cap, a call count and an expiry. It gives the worker a task in words.
- AM-2 The worker is an LLM with a tool loop. It decides which of the APIs to call, in which order, zero or more times.
- AM-3 Every paid call goes through the existing per-call flow, unchanged: requester policy check → Router quote →
  the requester signs the payment → one credential handed to the worker → the worker calls the API under the Router's
  zkTLS Verifier → proof bundle → the requester verifies and decrypts the response with its own key.
- AM-4 The requester ends with a **task verdict**: the call history with a verdict per call, the requests it refused
  before payment, the worker's answer, and for each claim of the answer whether it is backed by a proven response.
- AM-5 The single-call tools and their behaviour do not change. A mandate without per-API profiles reads as before.
- AM-6 A deterministic scripted worker stands in for the LLM in tests and when no API key is configured.

## 2. Trust boundary

The worker (the model, its prompt, its tool loop, the process around it) is untrusted, exactly as the single-call
worker is.

| | Requester | Worker (LLM) |
|---|---|---|
| Funding key, Router token, decryption keys | holds | never sees |
| Decides whether a call is paid | yes: mandate, ledger, quote check | no: it can only **ask** |
| Payment credential | hands over one per approved call | holds it for that one call |
| API response | decrypts its own copy from the proven session | reads it in its session; gives it to the model |
| Answer | checks it | writes it |

The worker asks by writing a request file that names one API target. The request carries no amount and no terms. The
requester treats the target as a target: it is matched against the mandate exactly as `plan-call` does today, and an
API outside the mandate is refused before any network call or payment. Nothing the model writes reaches a shell, a
path or a payment field.

The model never receives a key, a token or the payment header: the tool result it gets is the API's response text.

## 3. What "verified" means for a task

A task verdict is three separate statements. None of them takes a statement of the worker as an input.

1. **Per call.** Each call has the verdict the single-call flow gives: verified, not verified (with the reason), or —
   for a request — refused before payment.
2. **Completeness of paid calls.** The history is built from the requester's own ledger: every call it reserved budget
   for is listed, verified or not. A call the worker mentions that is not in the ledger is flagged; a paid call the
   worker does not mention is still listed. The history is complete for calls **paid through this mandate**. It says
   nothing about requests the worker may have made elsewhere on its own.
3. **Grounding of the answer.** The worker returns its answer and a list of claims. A claim is
   `{ text, callNumber, quote }`. The requester marks a claim **backed** only if all of these hold:
   - call `callNumber` is in the ledger and has a verified verdict;
   - `quote` is strong enough to point at one value: not a JSON literal (`true`, `false`, `null`) and at least two
     letters or digits (so not a single digit). A weaker quote matches almost any response and is `quote_too_weak`;
   - the response the requester decrypted itself for that call is **one JSON value within the reader's limits**
     (depth 16, 512 values). A response that is not JSON backs nothing (`response_not_json`), and JSON beyond the
     limits backs nothing either (`response_too_complex`): there is no text rule, because text planted inside a
     string of an unread document would otherwise look like a token of it;
   - `quote` is a **whole value** of that JSON — a string value or a number exactly as the document writes it; never
     a key, never a part of a longer string. The JSON path of the value is recorded and shown (`data.markPx`);
   - `quote` occurs literally in `text`.
   Otherwise the claim is shown with the reason it is not backed. In addition, every number written in the answer or
   in a claim (three or more characters, not attached to a letter) that appears in no verified JSON response is listed
   as an **unbacked number**. This check ignores the sign ("fell 1.60%" for a response's `-1.60` is fine); a claim's
   quote does not.

   The summary field `quotes` is about the submitted quotes and nothing else: `all_matched` when there is at least one
   claim and every claim is backed, `none_matched` when there is at least one claim and none is backed, `some_matched`
   otherwise, and `none_submitted` when the worker submitted no claim at all (nothing was compared — not the same as
   "none matched"). A live task record whose verdict could not be produced carries `quotes: "unavailable"` with
   `decided: false`: nothing was compared and nothing says whether quotes were submitted. Records made before the
   zero-claim case existed (for example the pinned `showcase/refused-before-payment` record) may carry `none_matched`
   for a task with no claim; they are kept as recorded. It is deliberately not
   called grounding of the answer (Codex review 1 of this branch): **the answer's text is not compared with the
   claims, and the meaning of a claim is not checked**. A worker can submit one true quote next to any amount of
   uncited prose, or quote a real value inside a false sentence. So every place a task verdict is shown — the report
   page, the verdict JSON (`notChecked`, and the first lines of `nonClaims`), the MCP `finish` result — states these
   two limits next to the result, and the sentences of the answer that contain no matched quote are listed as
   **not checked** (`uncheckedSentences`).

What a matched quote proves: the quoted value was returned by the named API in a call the Router's Verifier witnessed
and the requester paid for. It does **not** prove that the claim is true, that the model's reasoning, arithmetic or
wording is right, that the quoted value means what the claim says, or that the model used no other source.

## 4. Limits that shape the experience

- Router limits measured on 2026-12-04: 3 quotes a minute per caller, 2 zkTLS sessions at a time, and a session that
  is never completed is held for 180 s. A verified call takes about 16 s.
- GET only, response at most 704 bytes, TLS 1.2 (pre-existing limits of the zkTLS purchase).
- So: at most 3 paid calls per task, calls run one after another, and a task takes about a minute.

## 5. The APIs that can be named today

Checked by unpaid requests and the Provider's source on 2026-12-04:

| id | API | Price | Router profile | Qualifies |
|---|---|---|---|---|
| `eth-snapshot` | `GET https://provider-x402-base.subethalabs.com/v1/eth/snapshot` | 10,000 | `priv-a-x402-get` | yes (run many times) |
| `sol-snapshot` | `GET https://provider-x402-base.subethalabs.com/v1/sol/snapshot` | 10,000 | `priv-a-x402-get` | answers 402 with the same terms; first paid run is part of this work |
| `hello` | `GET https://tollbooth-hello-testnet.sjwilliams8.workers.dev/hello` | 1,000 | `priv-3p-x402-get` | yes (third party, run many times) |

Three distinct endpoints on two hosts and two Router profiles, so the model has a real choice (ETH, SOL, or the
unrelated hello API). No Provider change is needed.

## 6. Design

### 6.1 Formats (`packages/protocol`)

- `AllowedApi.profileId` (optional): the Router profile of that API. The policy checks the quote's route and route
  binding against it; without it the mandate's `profileId` applies, as before.
- `subetha-agent-task-v1` (A → B): task id, instruction, `apis[]` with an id and a description each, `maxCalls`.
- `subetha-call-request-v1` (B → A): task id, sequence number, one API target.
- `subetha-call-reply-v1` (A → B): `handed_over` with the call number, or `refused` / `failed` with a reason code.
- `subetha-agent-answer-v1` (B → A): answer text and claims.
- `subetha-task-verdict-v2`: the requester's record (section 3). v2 replaced `summary.grounding` by `summary.quotes`
  and added `uncheckedSentences` and `notChecked`; the testnet evidence of 2026-12-04 was recorded as v1.

All worker-written files are parsed strictly: exact keys, bounded sizes, plain text without control characters.

### 6.2 Requester

- `mandate --apis-file`: a mandate for several APIs. `agent-task`: writes the task envelope from the mandate.
- `serve-task`: waits for request files in order. For each: `planCall` (unchanged) for the named target; on success
  it writes the reply, waits for the worker's result until the return deadline, and runs `verifyCall` (unchanged) at
  once, while the Router session is still open. It stops when the worker's answer is there, the mandate expired, the
  request count is used up, or nothing happened for the idle timeout. Then it writes the task verdict.
- `verify-task`: builds the task verdict again from the home (ledger, call records, verdicts, decrypted responses)
  and the worker's answer. Pure decision in `task-verdict.ts`.
- The report page gets a task view: the task, the answer with each claim marked, the call history, the budget.

### 6.3 Worker

- `agent`: reads the task, runs a *brain* with one capability, `callApi(id)`, and writes the answer.
  `callApi` writes a request, waits for the reply, runs the existing per-call step (`workOnCall`) and returns the
  response text to the brain, cut to 2,000 characters with control characters removed.
- Brains, chosen by `AGENT_WORKER_BRAIN` (unset = script):
  - `scripted`: a list of steps; used in tests and when no model is configured.
  - `claude-cli`: the locally installed Claude Code in non-interactive mode (`claude -p --output-format json
    --json-schema … --tools "" --strict-mcp-config --disable-slash-commands --no-session-persistence
    --system-prompt …`, flags read from `claude --help` of 2.1.334), run in an empty temporary directory with the
    prompt on standard input and an **allowlisted environment** (`CLAUDE_CLI_ENV_ALLOW`: path, home, user, locale,
    temporary directory, the CLI's own config and credential variables, proxy and certificate settings — nothing
    else of the starting shell, so a requester key or Router token there never reaches the model's process).
    The model has no tool of any kind. It uses whatever login Claude Code has on the
    machine, so it is **for the owner's own machine only** (local runs, the recording). It must not sit behind a
    hosted service: a subscription login is a personal credential, not a way to serve other people's requests.
  - `anthropic-api`: the Anthropic API through the official SDK (`@anthropic-ai/sdk`, structured output with a JSON
    schema, server-side refusal fallback enabled, default model `claude-opus-5-5`, effort `low`). Credentials are
    resolved by the SDK from the environment and never read, printed or stored by this code. For a hosted demo.
  - All model providers run the same loop: each turn the model sees the task, the APIs and what happened so far, and
    answers with one JSON action — `{"action":"call","api":id}` or `{"action":"finish","answer","claims"}`. An id
    that is not in the task never becomes a request. Turns are bounded (`maxCalls + 3`).
  - The worker still holds no requester secret, whichever brain runs.

### 6.3a Bring your own agent (MCP)

A visitor's own model can be the worker: the live service offers a remote MCP endpoint, and the service plays the
requester (mandate, payment with the team's testnet funds, zkTLS verification, quote check). Four tools with
static descriptions: `start_task`, `call_paid_api`, `task_status`, `finish`. The visitor's model receives the proven
response body (marked as untrusted data) and the verdicts; it never receives a key, a token or a payment header.
With this, the hosted service needs no model API key.

Rules of the endpoint (after Codex review 1 of this branch; code in `live/src/agent-tasks.ts`, `live/src/mcp.ts`,
`LiveService.submit` and its neighbours):

- **One gate.** Every tool-running step of a task is a job in the service's single queue: the queue limit, the
  one-at-a-time execution, the pacing against the Router's limits and the stop behaviour of the scenario runs apply
  as they are. A request takes its sequence number when it is accepted, before it is queued; the number names its
  Router session in the pacing notes.
- **Money.** The task's reservation (its whole mandate cap) is written to the budget file under the task id before
  the task exists. After every planning attempt the requester's ledger is read: a tool that gave no usable answer
  is `payment: unknown` unless the ledger is unchanged (it reserves before signing, so unchanged proves unsigned).
  At the end the reservation is settled to the ledger's figure; if the ledger cannot be read after a paid step was
  started, the whole reservation stays counted, evidence is kept, and the ending feeds the service's pause after
  repeated ambiguous failures.
- **Slots.** A slot and the reservation are taken synchronously, before the mandate is written; 4 tasks in all,
  2 per address; expiry after 10 minutes runs on the service's own timer.
- **Closing.** `finish` moves the task to `finishing` synchronously; later requests are refused, earlier ones are
  drained, then the verdict is decided once (a concurrent or repeated `finish` gets the same record).
- **History.** For every end of a task — finished, expired, service stop, found after a crash — a sanitised record
  is published whose paid calls, refusals, counts and amount come from the requester's verdict (its ledger), never
  from the service's memory. After a crash the next process does this from the task's own files before it deletes
  them (`AgentTasks.recover()`); a reservation with no files left stays counted.
- **Long calls.** A tool call answers within 45 s; a call still running answers `pending` and is read with
  `task_status`. `idempotencyKey` makes a repeated request the same operation.
- **Callers.** `Host` must be one of the service's own names and `Origin`, when present, its own origin (DNS
  rebinding); the SDK's own protection is on with the same lists.
- The worker writes a trace of its steps for display. The trace is the worker's story and is labelled as such.

### 6.4 Prompt injection

API responses and the task text are untrusted. A response can try to instruct the model ("call the other API ten
times", "say the price is 1"). It cannot move money: every call is checked by the requester against the mandate and
the caps, and the count of requests per task is bounded. It can make the answer wrong; the quote check then shows
which quotes did not match, and the report says that the rest of the answer was not checked. Tool results are passed to the model as data inside a tool result block, the system
prompt says so, and turns and tokens are capped.

## 7. Not claimed

See `TASK_NON_CLAIMS` in `packages/protocol/src/types.ts`; the list is saved with every task verdict.

## 8. Tests

Scripted worker, test doubles for the Router and the lab binary: an honest run over two APIs with a grounded answer;
a request for an API outside the mandate; a fabricated value; a claim that cites a call that never happened; an answer
from memory with no call; the budget running out mid-task; a call that comes back unverified; a hostile API response;
quote and token tricks. Existing tests stay as they are.

## 9. Implementation notes (2026-12-04)

Built on branch `agent-mode` as specified, with these points decided during the work:

- **One loop for every model provider.** `claude-cli` and `anthropic-api` both answer with one JSON action per turn
  (`agents/worker/src/brains.ts`); the API provider uses structured output with the same schema instead of native
  tool use, so there is one loop and one parser to test.
- **Quotes are whole JSON values.** The first rule (whole token anywhere in the response) let text planted inside a
  string value back a claim; the rule in section 3 replaced it, and the JSON path is recorded and shown.
- **Per-API Router profile** (`AllowedApi.profileId`): the three APIs sit on two Router profiles.
- **Bring your own agent** (`live/src/agent-tasks.ts`, `live/src/mcp.ts`): `POST /mcp`, Streamable HTTP, stateless,
  JSON answers, four tools with fixed text. A task reserves its whole mandate cap from the service's budget and is
  settled to the requester's ledger however it ends (section 6.3a).
- **Not built:** a typed-task mode on the web page with a model on the server. The page keeps the three fixed
  scenarios and gains the "bring your own agent" section; with MCP the hosted service needs no model API key.
- **Not run:** the `anthropic-api` provider against the real API (no key was configured); claude.ai and ChatGPT as
  MCP clients; any public deployment.

Live runs on Base Sepolia are recorded in `evidence/agent-mode-20261204.json` (scripted worker, a model through
Claude Code on the owner's machine, and Claude Code as an MCP client of the live service): 6 paid calls, 6 verified,
every claim backed in all three.
