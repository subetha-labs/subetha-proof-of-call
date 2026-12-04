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
| `skipped-api` | returns a report without calling the API | `not_verified` (`no_bundle`); the requester paid the Router, the API was never paid |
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
| `POST /api/runs` | start a run: `{"scenario":"verified","api":"eth-snapshot"}` (`askHost`, `askPath` for `refused`) |
| `GET /api/start?scenario=…&api=…&confirm=yes` | the same, for tools that can only fetch a URL |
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
- **Spend without a bound.** One run at a time. A paid run reserves its mandate cap before it is queued and is
  settled to what the requester's own ledger says was spent. Paid runs stop when the day's cap or the lifetime cap
  is reached (the `refused` scenario still runs). Runs per address per hour and per day, and runs per hour overall,
  are limited. `LIVE_DISABLED=1` refuses every new run.
- **Run into the Router's limits.** A Router allows a few quotes per minute and a few zkTLS sessions at a time, and
  a paid call that is never proven holds a session until its deadline. The service notes its own quotes and
  sessions (same file format as the launcher) and waits, telling the visitor why and until when.
- **Show a secret or a local path.** The public record of a run is built from named fields with checked shapes;
  the tools' raw output is never forwarded. The worker's report is cut to one line of printable ASCII and shown as
  text. Each run's private working files (the requester's call keys, the hand-off with the payment credential) are
  deleted when the run ends; only the public record and the report page are kept (the newest `LIVE_RETAIN_RUNS`).
  As a last check, every response is scanned for the configured secret values and local path prefixes and is
  withheld if one is found.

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
See [DEPLOY.md](DEPLOY.md) for what the host needs and for every variable.

## Tests

`tests/live-service.test.ts` and `tests/live-server.test.ts` run the service with the repository's test doubles
behind its steps (the real `planCall`, `work`, `verifyCall`, ledger and report code against the fake Router and
the fake lab binary): the three scenarios, the queue, pacing, the caps, the rate limits, storage, the request
limits, the headers, the output guard and what each child process is given. They reach no network.

## Status

Run on this repository's development machine on 2026-12-04 against a local Router on Base Sepolia: all three
scenarios through the page and with `curl` as `/llms.txt` describes. It is **not deployed** to a public host yet.
