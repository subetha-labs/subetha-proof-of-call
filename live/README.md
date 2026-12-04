# live/ — the live demo service

A small HTTP service that lets anyone run the Proof of Call flow from a browser or with `curl`, with no wallet,
no funds and no software. The team hosts it and pays with its own **testnet** funds (Base Sepolia test USDC).

It exists because the flow itself cannot be run by an outsider: it needs a running SubEtha Router with a zkTLS
profile, the zkTLS lab binary and funded keys on one host. This service is that host, behind a queue and
spending caps.

## What a visitor can do

Pick one of three scenarios and one of two APIs, press Run, and watch the steps:

| Scenario | What the worker does | Expected result |
|---|---|---|
| `verified` | calls the API named in the mandate, under the Router's zkTLS Verifier | `verified`, two transactions |
| `skipped-api` | returns a report without calling the API | `not_verified` (`no_bundle`); the requester's payment went to the Router, and no transaction reference for a payment to the API is obtained |
| `refused` | asks to be paid for a different API (the default one, or any host and path the visitor types) | `refused_before_payment`; nothing signed, no transaction |

Every run executes the **same command-line tools** as the demo launcher (`agents/requester/src/cli.ts`,
`agents/worker/src/cli.ts`), each in its own process: `mandate`, `task`, `plan-call`, `work`, `verify`, `ledger`,
`report`. The result page shows the verdict, each check, the payment id, links to the transactions on the block
explorer, the worker's one-line report and the requester's HTML report for that run. Each run has a permanent
address (`/runs/<id>`).

## Addresses

| Address | What |
|---|---|
| `/` | the page |
| `/llms.txt` | plain-text guide for an AI assistant or a person with `curl`: what this is, exact commands, how to read a result, how to check it on chain |
| `/api` | the same facts as JSON |
| `POST /api/runs` | start a run, JSON body only: `{"scenario":"verified","api":"eth-snapshot"}` (`askHost`, `askPath` for `refused`). **The only request that changes anything**: every `GET` and `HEAD` only reads, so a crawler, a link preview or a prefetcher cannot start or pay for a run |
| `GET /api/runs/<id>` | the run: state, steps, result, queue position and estimate |
| `GET /api/runs/<id>/events` | server-sent events: the run after every change |
| `GET /api/runs` | recent runs |
| `GET /api/status` | whether runs are accepted, the queue, the day's remaining test budget, the two APIs |
| `/runs/<id>`, `/runs/<id>/report` | the run as a page, and the requester's report |
| `/healthz` | `{"ok":true}` when the process answers |

## What it will not do

- **Pay or fetch anything a visitor names.** A paid call only goes to one of the two configured APIs. The host and
  path a visitor may type are used in the `refused` scenario only, where the requester compares them with the
  mandate and stops; that step is started with no funding key, placeholder Router credentials and an unreachable
  Router address, so it could not pay or reach anything even if the mandate check were wrong. A typed API equal to
  the allowed one is rejected before a run is created.
- **Spend without a bound.** One run at a time. A paid run reserves its mandate cap **on disk** before it is
  accepted, and the reservation is settled to what the requester's own ledger says was spent — read from the ledger
  whatever the tools printed or failed to print. If the process dies in between, the next start finds the
  reservation and keeps it counted unless a private state written before the paid step shows that step had not
  begun. If the ledger cannot be read after a paid step was started, the whole cap stays counted and the run says
  `payment: unknown`. Paid runs stop when the day's cap or the lifetime cap is reached (the `refused` scenario still
  runs). Runs per address per hour and per day, and runs per hour overall, are limited. `LIVE_DISABLED=1` refuses
  every new run; stopping the service refuses new runs, cancels the queued ones, cancels the run in progress at the
  latest immediately before its paid step, and lets only a run that has begun that step finish.
- **Guess its books.** The budget file is created once, explicitly (`npm run live -- init-budget`), and only on an
  unused data directory. Without it, with a file that is not valid in every part, after a failed write, or while
  the clock shows a day before the latest day the budget has seen, paid runs are off; an invalid file is never
  rewritten. After a few paid runs in a row whose payment status could not be established, paid runs pause until
  an operator resumes them, and what is known about those runs is kept privately.
- **Leave a prover behind.** Each tool runs under a small supervisor that leads a process group of its own and ends
  only when the group is empty. On a timeout the whole group (the tool and the native prover it started) gets
  SIGTERM, then SIGKILL, and the next step waits until it is gone; if that cannot be confirmed within a bound, the
  service exits rather than start anything next to it.
- **Run into the Router's limits.** A Router allows a few quotes per minute and a few zkTLS sessions at a time, and
  a paid call that is never proven holds a session until its deadline. The service notes its own quotes and
  sessions in a file only it writes (the launcher's format) and waits, telling the visitor why and until when.
- **Show a secret or a local path.** The public record of a run is built from named fields with checked shapes;
  the tools' raw output is never forwarded. The worker's report is cut to one line of printable ASCII and shown as
  text. Each run's private working files (the requester's call keys, the hand-off with the payment credential) are
  deleted when the run ends; only the public record and the report page are kept (the newest `LIVE_RETAIN_RUNS`).
  The report page is written into the run's private working directory, checked, and only then copied into the
  public one; a page the stored record does not name is never served.
  As a **supplementary** check, every record (before it is stored), every report page (before it is published) and
  every response is scanned for the configured secret values, local path prefixes and the values the tools printed
  under sensitive-looking field names during a run. A record that fails is replaced, in what is stored and served,
  by a bare projection (fixed texts, step states, the payment status; no visitor text, no tool text) marked
  `withheld`, which is checked again; the run itself goes on and is settled as usual. This catches a whole value appearing
  as it is (also JSON- or HTML-escaped); it cannot notice a value that was split or re-encoded, so it is a detector,
  not the guarantee. The guarantee is the construction described above.

## What a result proves

The page says it in one box, and so does every finished run's JSON: `verified` is the Router's statement about one
call, made to a requester who trusts the Router as the witness (proxy TLS mode). The transactions can be checked
by anyone on the block explorer; the zkTLS checks cannot be re-verified by a third party from this page.

## Run it

```bash
npm run live
```

It needs the same environment as `demo/run-testnet.sh` (a Router checkout and a running Router with the private
profiles, the lab binary and SRS file, the requester's funding key) and listens on `127.0.0.1:8600` by default.
On a new data directory, create the budget file once first, or paid runs stay off:

```bash
npm run live -- init-budget
```

See [DEPLOY.md](DEPLOY.md) for what the host needs, for every variable, and for the operator commands
(`init-budget`, `resume-paid`).

## Tests

`tests/live-service.test.ts` and `tests/live-server.test.ts` run the service with the repository's test doubles
behind its steps (the real `planCall`, `work`, `verifyCall`, ledger and report code against the fake Router and
the fake lab binary): the three scenarios, the queue, pacing, the caps and their recovery after a crash, payment status when a tool gives
no answer, stopping with a queue, the rate limits, storage, the request limits, the headers, the output guard, what
each child process is given, and that a timed-out tool takes its child processes with it. They reach no network.

## Status

Run on this repository's development machine on 2026-12-04 against a local Router on Base Sepolia: all three
scenarios through the page and with `curl` as `/llms.txt` describes. It is **not deployed** to a public host yet.

## Bring your own agent (MCP)

`POST /mcp` is a remote MCP endpoint (Streamable HTTP, stateless, no authentication). A visitor's own model connects
as an MCP client and plays the **worker**; this service plays the **requester**: it writes a mandate over three paid
APIs, pays with the team's test funds for each call it approves, has each call witnessed by the Router's zkTLS
Verifier, and checks the answer against the responses it decrypted itself. The visitor's model never receives a key,
a token or a payment header. Turn it off with `LIVE_AGENT_TASKS=0`.

| Client | How to connect |
|---|---|
| Claude Code | `claude mcp add --transport http proof-of-call <origin>/mcp` (checked with Claude Code 2.1.334) |
| Claude (web or desktop, Pro or Max) | Customize → Connectors → "+ Add" → "Add custom connector", paste `<origin>/mcp` (steps as in Anthropic's help article; not run by us) |
| ChatGPT and other MCP clients | add a remote MCP server with `<origin>/mcp` (not run by us) |

Then ask the model, for example: "Use the proof-of-call tools: start a task, do it, and show me the report link."

Tools: `start_task(task?)`, `call_paid_api(taskId, apiId | url)`, `finish(taskId, answer, claims[])`. A finished task
is at `/tasks/<taskId>` (JSON) and `/tasks/<taskId>/report` (page). Tasks share the queue pacing, the per-address
rate limit and the daily and lifetime budget of the scenario runs; a task reserves its whole mandate cap (24,000 at
today's prices) and returns what it did not spend. A paid call takes about 20 seconds; some MCP clients time out a
tool call after 60 seconds, which a call that has to wait for the Router's limits can exceed.

Specification: `specs/agent-mode.md`. Test: `tests/live-mcp.test.ts` (the official MCP client SDK against this server).
