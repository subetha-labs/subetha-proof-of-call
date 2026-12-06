# SubEtha Proof of Call: public preview

A small web front that lets an outside visitor start ONE fixed, real testnet run of the worker-executor flow from a
browser and see its outcome. The requester service (`poc serve`) hires the configured worker. The worker runs the TLS
session and builds the zkTLS proof on its own host. The requester pays the Router in test zUSDC and verifies the proof.

`server.ts` is one file: plain `node:http`, no framework, no new dependency. It talks to the running requester service
over that service's own local socket (`serve.sock` in its data directory). This is the same channel
`poc serve submit|status|result` uses. Nothing is spawned and no shell is involved.

## First start: initialize the state once

```sh
PREVIEW_STATE_DIR=<private dir> npx tsx live/preview/server.ts init
```

`init` creates `preview-state.json` (lifetime runs used: 0) and refuses if one already exists. A normal start never
creates the file: when it is missing, the preview stops with an error. A deleted file, a missing volume or a mistyped
directory therefore never hands out a fresh lifetime allowance. If the deployment ran before, restore its state file
rather than running `init`. Restoring an older backup also restores an older counter: reconcile it with the runs
recorded since (for example the requester's task list) before starting again.

## Run

```sh
PREVIEW_STATE_DIR=<private dir> PREVIEW_POC_DATA_DIR=<requester data dir> \
PREVIEW_PUBLIC_ORIGIN=https://preview.example.org PREVIEW_TRUST_PROXY=1 PREVIEW_PORT=8790 \
  npx tsx live/preview/server.ts
```

The requester service must already be running on that data directory (`poc serve --data-dir <dir>`). It must be set up
with `--mode worker-executor` and `--inbound zusdc`; otherwise the preview refuses to start. The preview never starts,
stops or reconfigures the requester service.

Run exactly ONE preview process per state directory. There is no cross-process lock, and two processes on one state
file would each keep their own counters.

Stop it with SIGTERM or Ctrl-C. A run in progress keeps running in the requester service. The next start of the
preview watches it again and stays busy until it ends, or until its recorded deadline if its task id was never
recorded.

## Configuration (environment)

| Name | Default | Meaning |
| --- | --- | --- |
| `PREVIEW_STATE_DIR` | required | Private directory for `preview-state.json`: counters, admissions and recent runs. Created by `init` (0700). Written atomically: temp file, fsync, rename, fsync of the directory. Checked in full on every start, including the persisted events and outcome of every run, field by field: each must be exactly what the whitelist functions produce from it. A malformed file stops the preview and is left as it is. |
| `PREVIEW_POC_DATA_DIR` | required | Data directory of the running requester service. Never shown. |
| `PREVIEW_PUBLIC_ORIGIN` | required | The exact https origin visitors use, e.g. `https://preview.example.org`: no path, no trailing slash, no credentials. A start must carry exactly this `Origin` string. |
| `PREVIEW_DEV` | unset | `1` allows running without `PREVIEW_PUBLIC_ORIGIN`. A start must then come from exactly `http://<Host>`, and the page footer says it is in development mode. Never set it on a public deployment. |
| `PREVIEW_HOST` | `127.0.0.1` | Must be a literal loopback address (`127.x.x.x` or `::1`); anything else is refused. |
| `PREVIEW_PORT` | `8790` | |
| `PREVIEW_TRUST_PROXY` | unset | `1`: count visitors by the LAST `X-Forwarded-For` entry, and only for connections from loopback (the proxy). Otherwise the socket address is used, and behind a proxy every visitor would share one quota. |
| `PREVIEW_WORKER_NAME` | `worker-local.subetha-agents.eth` | The worker hired (Sepolia ENS name). |
| `PREVIEW_TASK_TEXT` | ETH mark price task | The task text: one plain line of at most 400 characters. |
| `PREVIEW_API_ID` | `eth-snapshot` | The one paid API allowed. |
| `PREVIEW_PER_CALL` / `PREVIEW_TOTAL` / `PREVIEW_MAX_CALLS` | `11000` / `11000` / `1` | Budget in base units (6 decimals). Hard ceilings: 100,000 per call, 3 calls. |
| `PREVIEW_EXPIRES_MIN` | `20` | Mandate lifetime, 5 to 60 minutes. Each admission records its own deadline: admission + 60 s submit window + this + 2 min. |
| `PREVIEW_LIMIT_IP_HOUR` / `PREVIEW_LIMIT_IP_DAY` | `2` / `4` | Per visitor. Addresses are canonicalized from their parsed bytes: an IPv4-mapped IPv6 address counts as its IPv4 address, and other IPv6 addresses count per /64. Visitor keys are stored as salted hashes. |
| `PREVIEW_LIMIT_GLOBAL_HOUR` / `PREVIEW_LIMIT_GLOBAL_DAY` | `8` / `40` | All visitors together. |
| `PREVIEW_LIFETIME_CAP` | `60` | Runs over the whole life of the state file, at most 1000. Never reset by a restart. |
| `PREVIEW_PAYER_ADDRESS` | from the requester config | Shown as a fallback explorer link when a call's transactions are not recorded. |
| `PREVIEW_MAIN_DEMO_URL` | unset | Optional link to the main public demo, shown in the "What this preview is" box. |

Every run uses exactly these values. A request contributes nothing to a run:
- its body must be a JSON object of at most 1 KiB and is ignored;
- the query string is never read;
- no header is looked at except `Origin`, `Sec-Fetch-Site`, `Content-Type` and, behind a trusted proxy,
  `X-Forwarded-For`.

## Caps, busy and refusals

- **One run at a time.** A start while one runs gets `429 busy` ("try again in a minute"). There is no queue, and a
  busy answer is not counted.
- **Busy while the requester may still be working.** The admission (run id, state `submitting`, `notAfter`,
  `deadline`) is written to the state file BEFORE the requester is asked.
  - **notAfter.** The submit carries `notAfterMs = admission + 60 s`. The requester service (`poc serve`, `answer` in
    `packages/toolkit/src/serve.ts`) checks it after its readiness refresh and right before it creates the mandate.
    Once that time has passed it refuses with `submission_stale` and creates nothing.
  - **deadline.** The run's `deadline` is `notAfter + PREVIEW_EXPIRES_MIN + 2 min`, so no mandate of the run can
    outlive it.
  - **Which answers end a run.** Only a requester answer that proves no task was queued ends the run (state
    `refused`). These are the refusals returned before the task is queued, listed in `PRE_ADMISSION_REFUSALS` in
    `server.ts`. Every other answer makes the run `uncertain`: a lost or timed-out answer, `withheld`,
    `requester_error`, `daemon_answer_invalid`, an unknown code, or a restart before the task id was recorded.
  - **Uncertain runs.** The preview stays busy until the run's deadline. The requester service offers no lookup of a
    task by anything the preview knows beforehand, so the deadline is waited out.
  - **Known tasks.** The preview gives up watching a known task at the same deadline, on the monotonic clock. It then
    marks the run `timed_out` only if the run's wall-clock deadline has also passed. Otherwise the wall clock was moved
    back, and the run stays `uncertain` with its original wall deadline, so a restart keeps blocking until that
    deadline.
  - **Clocks.** The monotonic deadline is set at admission and used for submitting, running and uncertain runs alike.
    After a restart it is rebuilt once from the persisted wall-clock deadline. Wall-clock jumps within a process
    neither extend nor shorten busy. The limit windows use the wall clock.
  - **Clock changes stop admissions.** The requester's expiries use the wall clock, so a wall-clock step could leave a
    mandate spendable after the preview's busy period. The preview tracks wall minus monotonic time from its start. It
    checks this at every admission, every watcher tick and every busy evaluation. Once the difference has moved by more
    than 30 s in either direction, new admissions stop until a restart: `503`, and `/healthz` shows
    `stoppedBecause: "clock_changed"`.
  - **Restart after a clock step back.** The state file keeps `lastSeenWall`, the latest wall-clock time any process
    saw, which is never lowered. The process keeps the highest wall time it has observed in memory, including from
    checks that save nothing, and writes it on every save. A process that starts with the wall clock more than 30 s behind it admits nothing.
    Open runs stay busy until their persisted wall deadlines.
- **A failed write of the state file** disables new admissions until a restart: `503` with a plain message, and
  `/healthz` shows `acceptingRuns: false`. It never ends a run in progress, which is still watched to its end. A failed
  save leaves no temp file; any temp file found at start is removed.
- **Per visitor, global and lifetime limits** as above, answered with `429` and `Retry-After` where it applies. At the
  lifetime cap the answer points to the recorded runs.
- **A run counts as soon as it is admitted,** whether it then succeeds, fails, is refused by the requester, becomes
  uncertain or times out. Only an unreachable requester service is not counted; it is checked before anything is
  counted.
- **Spend.** Each run spends up to `PREVIEW_TOTAL` base units of test zUSDC from the requester's payer. With the
  defaults the lifetime cap allows up to 60 x 11,000 = 660,000 base units (0.66 test zUSDC). A run fails, and still
  counts, when the payer runs out.
- **Availability.** Under the default limits, visitors from several addresses can use up all 60 lifetime runs in a
  little over a day: 40 a day globally, and one address can take 4 a day. A judge who comes later may then find no run
  left. To raise the caps deliberately:
  1. stop the preview;
  2. raise `PREVIEW_LIFETIME_CAP` (and the hour or day limits if wanted);
  3. check that the payer holds enough test zUSDC for the new cap times `PREVIEW_TOTAL`;
  4. start again.

  The counter in the state file is kept, so raising the cap adds exactly the difference.

## Routes

- `GET /` one self-contained page. The inline style and script are allowed by their sha256 hashes in the CSP: no
  `unsafe-inline`, no eval, no external resources. The page is driven by pure functions exported by `server.ts` and run
  by the page from the same source (`PAGE_LOGIC_SOURCE`):
  - `classifyPost` sorts a start's answer into three kinds:
    - accepted: only a 202 with a well-formed run;
    - refused: only a structured pre-admission refusal of this server;
    - ambiguous: everything else, including an unreadable 202, a proxy's error page or a network failure.
  - `pageStep` is a reducer (state + event → state, button, acknowledgement, message, next request):
    - an ambiguous start sets a flag that survives polling and reconciliation and is cleared only by the second,
      clearly labelled button ("I have checked the recent runs: allow another start");
    - an active run is followed;
    - `busy` keeps the button disabled;
    - if the run list cannot be read, the page says only that the state is unknown.

  Polling retries with a bounded backoff (up to 30 s, 10 tries), then asks for a reload.
- Each call is shown as "Call N" with its "Reserved budget". "Paid (zUSDC to the Router)" and the transaction link
  appear only when the outcome carries that call's zUSDC inbound transaction. Otherwise the page says "No payment
  transaction is recorded for this call. A reservation alone does not establish that a payment was made."
- `POST /api/runs` starts the fixed run. It needs `Content-Type: application/json`, an `Origin` exactly equal to
  `PREVIEW_PUBLIC_ORIGIN`, and, if sent, `Sec-Fetch-Site: same-origin`. It answers `202` with the run: an opaque `id`,
  plus the requester's task id once known.
- `GET /api/runs/<id>` the run: state, progress events, elapsed seconds and, when finished, the filtered outcome.
- `GET /api/runs` the 20 most recent runs (same shape), the active run id, `busy`, the limits and the lifetime count.
- `GET /healthz` `{ ok, busy, acceptingRuns }`.

Other paths answer `404`, and other methods `405`. Every answer carries `nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer`, COOP/CORP and `Cache-Control: no-store`.

## What it exposes, and what it never exposes

Each value shown is rebuilt and checked against the shape it must have, and everything else is dropped. Runs read back
from the state file go through the same rebuild before they are answered. Shown:
- the requester task id, the task state and the end reason codes;
- the worker's ENS name, the address it resolved to, and the block;
- the acceptance and answer signature checks;
- per call:
  - the API line, the zkTLS verdict and reason code, the amount and asset, the payment id;
  - the zUSDC payment to the Router and the Router's USDC payment upstream, as Base Sepolia explorer links. They come
    from the requester's own records: `get_result`'s `requesterToRouterTx` / `routerToApiTx`, built from the call's
    inbound and outbound transaction references;
- the audit summary: disagreements, proof verified by the binary, and attribution (grant, session record, worker
  statement);
- how many quoted values are backed;
- elapsed seconds.

The worker's answer text is shown only if it is at most 300 characters and consists solely of letters, digits, spaces
and `. , ; : = ( ) - _ %`, contains no unbroken run of 24 or more letters and digits, and passes the final output check
(no `Authorization`, `Bearer`, `token`, `secret` and the like). Otherwise it is not stored, and the page shows
"answer withheld by the preview's filter". The signature validity and the verdict are still shown.

Never shown or stored:
- local paths (data directory, report file, audit file) and the socket;
- tokens, payment headers, keys and the Router principal;
- the worker's endpoint;
- raw logs, error details from the requester, and stack traces.

A last check on every JSON answer withholds the whole answer if anything path- or credential-like is still found.

## Behind Caddy

```caddyfile
preview.example.org {
	encode gzip
	header Strict-Transport-Security "max-age=31536000"
	request_body {
		max_size 4KB
	}
	reverse_proxy 127.0.0.1:8790 {
		# Overwrite (not append) the client address; the preview takes the last entry.
		header_up X-Forwarded-For {remote_host}
	}
}
```

Set BOTH `PREVIEW_TRUST_PROXY=1` and `PREVIEW_PUBLIC_ORIGIN=https://preview.example.org`. Without the first, all
visitors share one quota. A proxy that passes a client-supplied `X-Forwarded-For` through unchanged would let visitors
pick their own key.

## Tests

`tests/preview/preview.test.ts` replaces the requester with a double, so no real hire is made. It covers:
- fixed parameters;
- every limit, including persistence across a restart;
- two simultaneous starts;
- the busy rule in each failure window: restart between the persisted admission and the submit answer, a lost or
  thrown submit answer, a save failure at admission, during submit and during polling;
- the deadline;
- the fail-closed state file: missing, `init`, malformed, stale temp files;
- the rebuild of poisoned persisted runs;
- the output filter against a poisoned requester answer;
- the answer whitelist;
- the loopback-only bind;
- exact-origin checks, including scheme mismatch, origins with a path or credentials, and missing fetch metadata;
- IP canonicalization;
- a page without external resources, with the CSP hashes recomputed from the served HTML.

There is no browser harness. The page's logic is tested through `classifyPost`, `pageStep` (whole event sequences) and
`paymentRows`, which are the same source the page runs. That includes the sequences ambiguous → busy → clear and
ambiguous → followed run, and a failed-purchase fixture. `tests/preview/serve-not-after.test.ts`
covers the requester side of `notAfterMs`:
- absent: unchanged;
- fresh: accepted;
- stale: refused before any mandate;
- a readiness refresh that outlasts it: refused;
- malformed: refused.
