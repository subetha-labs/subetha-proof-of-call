# Deploying the live demo service

The service is deployment-agnostic: one Node process that listens on loopback and starts the repository's own
tools as child processes. This page lists exactly what the host needs. Nothing here has been deployed to a public
host yet (see "Known gaps").

## What the host needs

1. **Node 22 or later**, this repository (`npm ci`), and a **SubEtha Router checkout with its dependencies
   installed** (`SUBETHA_ROUTER_DIR`): the requester tool imports the Router's client, signing helper and
   intent-envelope function from it at run time.
2. **A running SubEtha Router on the same host**, reachable on loopback (`SUBETHA_ROUTER_URL`), in the real
   composition, with:
   - a private (zkTLS) profile for each of the two APIs (`LIVE_PROFILE_ETH_SNAPSHOT`, default `priv-a-x402-get`;
     `LIVE_PROFILE_HELLO`, default `priv-3p-x402-get`), proxy TLS mode;
   - a principal and token for this service (`SUBETHA_ROUTER_PRINCIPAL`, `SUBETHA_ROUTER_TOKEN`);
   - an inbound x402 facilitator that settles Base Sepolia test USDC for the Router's recipient;
   - a funded outbound key (test USDC for the upstream payments; about 0.01 per verified ETH-snapshot run);
   - its own budget at least as large as this service's lifetime cap.

   The Router and the worker must share the host: the Router's zkTLS Verifier listens on a loopback port it picks
   per session, and the worker connects to it there.
3. **The zkTLS lab binary `delivery`, built for the host's operating system and CPU**, and the SRS file
   `bn254_g1.dat` (about 134 MB). The Router's configuration pins the binary's SHA-256, so the Router and this
   service must use the same file (`SUBETHA_ZKTLS_DELIVERY_BIN` or `SUBETHA_ZKTLS_LAB_DIR`, `SUBETHA_ZKTLS_SRS_DAT`).
4. **The requester's funding key** (`SUBETHA_PAYER_PRIVATE_KEY`): a testnet key holding Base Sepolia test USDC.
   No ETH is needed (the payment is an EIP-3009 authorization settled by the facilitator). Fund it with about the
   lifetime cap.
5. **Outbound network access** from the host to the two APIs, the Router's facilitator and its RPC endpoints.
6. **A reverse proxy with TLS on the same host** (Caddy below). The service speaks plain HTTP and must listen on
   loopback only (the default; with `LIVE_TRUST_PROXY=1` any other `LIVE_HOST` is refused at start). With
   `LIVE_TRUST_PROXY=1` the service takes the client address from the last `X-Forwarded-For` entry, and only on
   connections that come from loopback, i.e. from the proxy. Use exactly this, so that the header holds the address
   of the connection the proxy accepted and nothing the visitor sent:

   ```
   {
       servers {
           # Read deadlines at the proxy: a client that sends its request line, headers or body slowly is cut off
           # here. (`write` is left unset: event streams stay open for minutes.)
           timeouts {
               read_header 10s
               read_body 10s
               idle 60s
           }
           max_header_size 16KB
       }
   }

   demo.example.org {
       # Oversized bodies are refused at the proxy. 16KB is the size of the largest MCP message (`/mcp`, a
       # tool call with an answer and its claims); the service itself still caps `/api/runs` at 2 KB.
       # With agent tasks off (`LIVE_AGENT_TASKS=0`), 4KB is enough.
       request_body {
           max_size 16KB
       }
       reverse_proxy 127.0.0.1:8600 {
           # Replace (not append to) whatever the client sent.
           header_up X-Forwarded-For {remote_host}
           # Server-sent events: do not buffer.
           flush_interval -1
       }
   }
   ```

   What limits one client, and where:
   - **In the service (always on):** at most 8 requests in progress per address, counted as soon as the headers are
     in (event streams and unfinished uploads included; the ninth is answered 429 and its connection closed); at
     most 4 event streams per address; a request body must be complete within 5 seconds (408 otherwise). These hold
     per address as reported by the proxy, so the proxy configuration above is what makes them mean anything.
   - **At the proxy:** the read deadlines and the size limits above.
   - **Not provided by Caddy's standard build:** a cap on TCP connections per client. Requests still reach the
     service after the proxy has read their headers, and a client can open many connections to the proxy itself.
     Put a connection limit in the host firewall, for example (nftables, 20 concurrent connections per source
     address to port 443):

     ```
     nft add table inet demo
     nft add chain inet demo input '{ type filter hook input priority 0; }'
     nft add rule inet demo input tcp dport 443 ct state new meter demo-conn '{ ip saddr ct count over 20 }' reject
     ```

     This rule has **not been tried on the target host**; test it (and the IPv6 equivalent with `ip6 saddr`) before
     relying on it. Without it, the proxy's own connection handling is the only bound on connections per client.

   Check the address rule once from outside: a request with a made-up `X-Forwarded-For: 1.2.3.4` must still be
   counted under your real address (start two more `refused` runs than `LIVE_FREE_RUNS_PER_IP_PER_HOUR` allows; the last
   ones answer 429 whatever the header says). No access log is needed; paths carry only run ids. If the proxy logs,
   it must not log request bodies.
7. **A writable data directory** (`LIVE_DATA_DIR`), used by this service alone:
   - `runs/` — public: the run records and report pages that passed the check; only these are served;
   - `budget.json` — the spending books (see "The budget file" below);
   - `paid-admission.json` — whether paid runs are paused after failures;
   - `router-usage.log` — the service's own pacing notes;
   - `work/` — private working files of the run in progress (deleted when it ends);
   - `recovery/` — private: for each run in progress, whether its paid step had begun;
   - `evidence/` — private: what is kept of runs whose payment status could not be established.

## The budget file

The budget file is the only record of what this deployment has spent. The service never guesses it.

- **A new deployment creates it once, explicitly:**

  ```bash
  npm run live -- init-budget
  ```

  (with `LIVE_DATA_DIR` set as for the service). This writes "nothing spent" and is refused when a budget file
  exists, and when the data directory already holds runs, working files, recovery states or evidence.
- **No budget file at an ordinary start:** paid runs answer 503 `budget_unavailable`; the `refused` scenario still
  runs; nothing is created. If the directory has been used, `init-budget` refuses too, because the file was lost,
  not never there. Restore it from a backup, or write it by hand with the real figures:
  `{"day":"YYYY-MM-DD","spentToday":"0","spentLifetime":"<total spent so far, smallest unit>","reservations":{}}`.
  When in doubt, set `spentLifetime` to the lifetime cap.
- **A budget file that is not valid in every part** (cut off, edited wrongly, a reservation that does not parse):
  nothing is taken from it, nothing is reconciled, and it is **never rewritten** — it stays as it is for you to look
  at. Paid runs are off; the old private files under `work/` and `recovery/` are kept too. One line in the log says
  so. Repair the file (or restore a backup) and restart.
- **A write that fails:** paid runs are off until the next start.
- **The clock:** `day` is the latest accounting day (UTC) that has been durably recorded: it is written with every
  reservation and settlement, and must be a real calendar day. It only moves forward. While the clock shows an
  earlier day, paid runs are off and the day's figure is kept; setting the clock back and forward again does not
  give the day's allowance out twice. A later day that was only looked at (a status read with nothing reserved or
  settled) is not written, so a restart starts again from the recorded day; no allowance is gained by that.
- **Back it up** with the rest of the data directory. Do not delete it to "fix" an error: it holds the lifetime spend.

## Hard bounds

The caps in this service are bookkeeping by a program that can have bugs and can be restarted, crashed or
misconfigured. Two things outside it are the real ceiling on what can be lost, and both should be kept small:

1. **The balance of the requester's funding key on this host.** Nothing can be paid to the Router beyond it. Fund
   it with about the lifetime cap, not more, and top it up by hand.
2. **The Router's own lifetime budget and its outbound key's balance.** Nothing can be paid to an API beyond them.
   Configure the demo Router with a budget near this service's lifetime cap.

If both are a few test USDC, that is the most a failure of every control in this document can cost.

## Environment variables (names only)

Secrets — put them in a root-owned environment file (mode 0600), never on a command line:

| Name | For |
|---|---|
| `SUBETHA_ROUTER_TOKEN` | the Router principal's token (requester processes only) |
| `SUBETHA_PAYER_PRIVATE_KEY` | the requester's funding key, testnet (requester processes only; never given to the worker or to the refused step) |

Locations and identities:

| Name | For |
|---|---|
| `SUBETHA_ROUTER_DIR` | the Router checkout |
| `SUBETHA_ROUTER_URL` | the running Router, e.g. `http://127.0.0.1:8402` |
| `SUBETHA_ROUTER_PRINCIPAL` | the principal id |
| `SUBETHA_ZKTLS_DELIVERY_BIN` or `SUBETHA_ZKTLS_LAB_DIR` | the lab binary |
| `SUBETHA_ZKTLS_SRS_DAT` | the SRS file |

The service itself (all optional):

| Name | Default | For |
|---|---|---|
| `LIVE_HOST`, `LIVE_PORT` | `127.0.0.1`, `8600` | where it listens |
| `LIVE_PUBLIC_ORIGIN` | empty | the public origin written into `/llms.txt` (e.g. `https://demo.example.org`). **Required for `/mcp` behind a reverse proxy**: the endpoint answers only to its own loopback names and to this origin's host (and refuses any other `Host` or `Origin` with 403) |
| `LIVE_DATA_DIR` | `runtime/live` in the repository | records, reports, budget |
| `LIVE_DISABLED` | unset | `1` = kill switch: no new run is accepted; old runs stay readable |
| `LIVE_AGENT_TASKS` | on | `0` = no MCP endpoint (`/mcp`, `/tasks/...` answer 404), and reservations of tasks an earlier process left open are counted as spent at start. On, a visitor's own agent selects APIs and submits its answer, and this service approves, pays for and executes the calls on its behalf; tasks use the same queue, pacing, budget, rate limits and pause as the runs, and tasks left open by an earlier process are closed from their own files before the service listens |
| `LIVE_TOOL_WAIT_SECONDS` | `45` | how long an MCP `call_paid_api` waits for its call before answering `pending` (1 to 55; MCP clients commonly give up on a tool call after 60 s) |
| `LIVE_DAILY_BUDGET_ATOMIC` | `600000` (0.6 test USDC) | paid runs stop for the UTC day at this spend |
| `LIVE_LIFETIME_BUDGET_ATOMIC` | `3000000` (3 test USDC) | paid runs stop for good at this spend |
| `LIVE_RUNS_PER_IP_PER_HOUR`, `LIVE_RUNS_PER_IP_PER_DAY` | `6`, `20` | per-address limits |
| `LIVE_RUNS_PER_HOUR` | `40` | limit for everyone together |
| `LIVE_FREE_RUNS_PER_IP_PER_HOUR`, `LIVE_FREE_RUNS_PER_IP_PER_DAY`, `LIVE_FREE_RUNS_PER_HOUR` | `30`, `100`, `200` | the same three limits for runs that cost nothing (the `refused` scenario), counted in their own bucket |
| `DEMO_ROUTER_INBOUND_RECIPIENT`, `DEMO_ROUTER_OUTBOUND_ADDRESS` | none | the Router's public addresses (where it receives the requester's payment; where it pays APIs from), as its operator states them. Shown in `/llms.txt`, `/api`, `/api/status`, each finished run and each report. The requester's own address is derived from the funding key at start (`DEMO_REQUESTER_ADDRESS` is used only when that fails); an address that is not stated is not shown |
| `LIVE_PUBLISH_RESPONSE_ETH_SNAPSHOT`, `LIVE_PUBLISH_RESPONSE_HELLO` | on | publish the proven response body of a verified call (at most 8 KB, checked by the output guard, served as plain text with `nosniff`); set `0` for an API whose content must not be shown |
| `LIVE_MAX_QUEUE` | `8` | runs that may wait |
| `LIVE_RETAIN_RUNS` | `200` | finished runs kept on disk |
| `LIVE_RETAIN_TASKS` | `200` | closed agent tasks kept on disk (records and reports), newest first |
| `LIVE_RETAIN_TASK_BYTES` | `50000000` | and at most this many bytes of them together; an open task, or one whose reservation is still held, is never removed |
| `LIVE_TRUST_PROXY` | unset | `1` = a reverse proxy on this host is in front: on loopback connections the client address is the last `X-Forwarded-For` entry. Needs a loopback `LIVE_HOST` |
| `LIVE_PROFILE_ETH_SNAPSHOT`, `LIVE_PROFILE_HELLO` | `priv-a-x402-get`, `priv-3p-x402-get` | the Router's private profile ids |
| `LIVE_STEP_TIMEOUT_SECONDS` | `150` | limit for one tool invocation |
| `LIVE_TRUST` | `mozilla` | TLS trust set for the API (public PKI) |
| `DEMO_ROUTER_QUOTES_PER_MINUTE`, `DEMO_ROUTER_MAX_SESSIONS`, `DEMO_ROUTER_SESSION_SECONDS` | `3`, `2`, `180` | the Router's limits the service paces against (set them if the Router's differ) |
| `LIVE_USAGE_FILE` | `router-usage.log` in the data directory | the service's own pacing notes. **This service must be the file's only writer**: it rewrites the file when it grows. Do not point the launcher's `DEMO_USAGE_FILE` at it; if a launcher is ever run on the same host against the same Router, it uses its own file, and each side then does not see the other's quotes and sessions |
| `LIVE_AMBIGUOUS_LIMIT` | `3` | after this many paid runs in a row whose payment status could not be established, paid runs are paused until `resume-paid` |

## A systemd unit

```ini
[Unit]
Description=SubEtha Proof of Call live demo
After=network-online.target

[Service]
User=proofofcall
WorkingDirectory=/opt/subetha-proof-of-call
EnvironmentFile=/etc/proof-of-call-live.env
# Node itself is the unit's main process (no `npx` or `npm` in between), so that the stop signal reaches the service.
ExecStart=/usr/bin/node --import tsx live/src/main.ts
Restart=on-failure
RestartSec=5
# KillMode=mixed: on stop, SIGTERM goes to the service ALONE. It refuses new runs, cancels queued ones, and lets a
# run that has reached its paid step finish; its tools (requester, worker, prover) are NOT signalled, so that run is
# not cut off in the middle of a payment. Only when the service has exited, or at the timeout, does systemd kill
# whatever is left in the unit (SIGKILL to the whole control group).
KillMode=mixed
# Must exceed the service's own stop limit: 5 remaining steps x (LIVE_STEP_TIMEOUT_SECONDS + 10 s) + 10 s.
# With LIVE_STEP_TIMEOUT_SECONDS=60 that is 360 s; with the default 150 it is 810 s (then set 830 here).
TimeoutStopSec=380

# Privileges: a dedicated user with no login and no other rights.
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=/var/lib/proof-of-call-live
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
LockPersonality=yes
UMask=0077

# Resources, for a host with 8 GB and 2 vCPUs that also runs the Router. The unit's cgroup contains the service,
# the tools it starts and the native prover (measured peak about 1.5 GB for one proof), one run at a time.
MemoryHigh=3G
MemoryMax=4G
TasksMax=256
CPUQuota=150%
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
```

With `LIVE_DATA_DIR=/var/lib/proof-of-call-live` and `LIVE_STEP_TIMEOUT_SECONDS=60` in the environment file (a
step normally takes a few seconds; 60 s keeps the stop deadline short). Run `init-budget` once as that user before
the first start. `PrivateTmp` is fine: the tools write only under the data directory. Create the user with
`useradd --system --no-create-home --shell /usr/sbin/nologin proofofcall`; the repository, the Router checkout, the
lab binary and the SRS file must be readable by it, and only the data directory writable.

The resource figures leave about 4 GB and half a core to the Router and the system. They come from one measurement
of the prover on another machine and have **not been tried on the target host**: watch `systemctl status` (memory
peak) during the first verified runs and adjust. If `MemoryMax` is hit, the run fails and its amount stays counted.
`ProtectHome=read-only` assumes nothing the unit needs to write lives under a home directory.

## Checks after starting

```bash
curl -s http://127.0.0.1:8600/healthz
```

```bash
curl -s -X POST http://127.0.0.1:8600/api/runs -H 'content-type: application/json' -d '{"scenario":"refused"}'
```

Read the run it names until `state` is `done`: the result must be `refused_before_payment`. Then one `verified`
run through the public address, and open its two transaction links.

Before pointing people at it, run the launcher's read-only preflight for each API on the host
(`npx tsx demo/preflight.ts <dir> --live`, see `demo/RELIABILITY.md`): Router, API offer, caps, clock, balances.

## Stopping and pausing

- Pause new runs: set `LIVE_DISABLED=1` and restart the service (see the next point for what the restart does).
  Old runs stay readable.
- Stop: `systemctl stop` (SIGTERM to the service alone, see the unit). From that moment new runs are refused
  (`demo_stopping`), every queued run is cancelled and its reservation released on disk, and the run in progress is
  cancelled at the latest immediately before its paid step (while it waits for the Router's limits, or while it is
  still writing the mandate and the task). Only a run that has already begun its paid step is left to finish.
- After a crash (or a kill): at the next start, each run the old process did not finish is shown as failed
  (`service_restarted`). Its budget reservation is still in `budget.json`. Whether its paid step had begun is in the
  private `recovery/` state written before that step: if it had not, the reservation is released; if it had, or the
  state cannot be read, the amount stays counted as spent (`payment: unknown`), because the truth can no longer be
  established. The requester's ledger of such a run and a note are moved to `evidence/<run id>/`. Only after that
  are the old private working files deleted.
- **Paid runs pause themselves** after `LIVE_AMBIGUOUS_LIMIT` paid runs in a row whose payment status could not be
  established (lost tool output, an unreadable ledger, a crash). Each of them stays counted — uncertainty is never
  refunded to restore availability — and paid runs answer 503 `paid_runs_paused`; the `refused` scenario still
  runs. Look at `evidence/` and at the requester key's transactions on the block explorer, fix the cause, then:

  ```bash
  npm run live -- resume-paid
  ```

  and restart the service. An unreadable `paid-admission.json` also means paused.
- **A tool whose processes cannot be confirmed stopped** — after SIGKILL to its process group and a bounded wait, or
  because its supervisor ended without acknowledging that the group was empty (killed from outside, for example by
  the out-of-memory killer) — : the service logs one line and exits with status 70 instead of starting anything
  next to them.
- **Paid runs that were accepted before paid runs were turned off** (the pause, a budget write that failed, a clock
  set back) do not pay: queued ones are cancelled when the pause trips, and every run checks again immediately
  before its paid step. Their reservations are released. systemd then kills
  what is left of the unit and starts the service again; the interrupted run is resolved as after a crash.
- See "The budget file" for a missing, invalid or unwritable `budget.json`.

## Known gaps

- **Not deployed anywhere public yet.** It has been run on the development machine only (macOS, arm64).
- **The lab binary exists only as a macOS arm64 build** on that machine. A Linux host needs its own build of
  `delivery` from the zkTLS lab repository (not public at the time of writing), and the Router on that host must be
  configured with that build's SHA-256.
- **Memory.** The proof step of a verified run and the Router run on the same host; the hosted testnet Router's
  machine (about 1.8 GB of RAM) has not been tried with it.
- **The health endpoint only says the process answers.** It does not check the Router, the API or the balances;
  use the preflight above.
- **The per-address limit counts what the proxy on this host reports.** Visitors behind one NAT share a limit; the
  global hourly limit and the daily budget still bound the cost.
- **Connection limits.** The service accepts 256 connections, 200 event streams in all, and per address 8 requests
  in progress and 4 event streams; it cuts a slow body after 5 seconds. Slow requests do reach the proxy, and after
  their headers the service: the per-address figures bound what one address can hold there, and the firewall rule
  above (untested on the target) bounds connections to the proxy. Many addresses together are bounded only by the
  totals.
- **Process cleanup was tried on macOS only.** Each tool runs under a supervisor that leads its process group and
  ends only when the group is empty; the behaviour with a process that has been re-parented to a subreaper that
  does not reap (a zombie that keeps the group id alive) has not been tested on Linux. The supervisor looks at the
  group with `ps`; if `ps` is missing it falls back to waiting the full grace period and killing the group.
- **Conservative counting can use the budget up without transfers.** A run whose payment status cannot be
  established stays counted in full. The pause after repeated such runs limits how far a persistent fault can go;
  it does not give the amounts back.
- **The output guard is a detector, not a guarantee** (see `live/README.md`).
- **An API failure costs one call.** If the API answers the paid request with something other than 200 (seen once
  in about 27 calls with the ETH snapshot Provider), the run ends as not verified and the amount is spent.
- **The Router's limits are paced from the service's own notes.** Other callers of the same Router principal
  (a launcher run on the same host that writes a different notes file) are not seen.
