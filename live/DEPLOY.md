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

## Witness rollout (demo host, D1-A)

The witness gateway (`witness/src/`, specs/witness-design.md) runs inside this service on the demo host
(`demo.subethalabs.com`, AL2023 arm64) on a second loopback listener, and shares ONE scheduler with the demo's lab
step: a demo run's session and proof, an agent task's call and a witness execution never run at the same time, and
a demo run takes its unit of that capacity before it pays (it waits, unpaid, while the witness holds every unit). The
witness origin is `https://witness.subethalabs.com` (DNS only, pointing at the same Elastic IP).

Files (no secrets in any of them; placeholders in `<...>`):

| File | Installed as |
|---|---|
| `live/deploy/proof-of-call-live.service` | `/etc/systemd/system/proof-of-call-live.service` (the demo unit plus `LimitCORE=0`, the witness data directory in `ReadWritePaths=`, `RuntimeDirectory=proof-of-call-witness` with `RuntimeDirectoryPreserve=restart`; `KillMode=mixed` kept) |
| `live/deploy/proof-of-call-live.witness.env.example` | lines added to `/etc/proof-of-call-live.env` |
| `live/deploy/witness-catalogue.example.json` | `/srv/poc/witness-catalogue.json` (`WITNESS_CATALOGUE_FILE`), without its zUSDC `inbound` entries (step 4.2) |
| `live/deploy/poc-router.witness.env.example` | lines added to the witness Router's environment (`/srv/poc/start-router.sh`) |
| `live/deploy/proof-of-call-worker.service` | `/etc/systemd/system/proof-of-call-worker.service` |
| `live/deploy/proof-of-call-worker.env.example` | `/etc/proof-of-call-worker.env` (root, 0600) |
| `live/deploy/witness.Caddyfile` | a second site block in `/etc/caddy/Caddyfile`, and lines in its global log filter (two for this rollout; two more filter lines, and after them the `@gateway_session` block, belong to the requester-executor rollout below; one more line, and after it the three `@grant_*` blocks, to the worker-executor rollout) |

Ports on the host, all bound to 127.0.0.1: Router main 8510 (proxied, exact routes only), **Router facts 8511
(`ROUTER_PRIVATE_FACTS_PORT`: never proxied, never opened; only the gateway in this process reads it)**, live 8600,
witness gateway 8610, worker 8790. The security group keeps 80/443 open to the world and 22 to the owner only; none
of these ports is ever added to it.

**Every step that changes the host is marked "owner go-ahead required"** (human-sensitive steps of the witness tasks
document: deployments, running a Router build, DNS/Caddy, enabling public admission, model spend). Read-only checks
are marked "read-only". The witness rollout is done with the demo's paid runs left as they are; restarts are done at
a moment with no demo run in progress (`curl -s http://127.0.0.1:8600/api/status` shows `"running":false` and no
queue).

**Before every Router restart** (step 3, rollback step 5): the Router keeps the hand-over of a private purchase in
memory, so a restart loses it for any purchase not yet past its session. An observation ("nothing is running right
now") is not enough: new purchases must be made impossible first. In this order:

1. **Pause, applied:** set `LIVE_DISABLED=1` (and, once the witness exists, `WITNESS_ENABLED=0`) in
   `/etc/proof-of-call-live.env` and restart the live service (its ordinary stop lets a run past its paid step and
   every admitted witness execution finish first); once the witness site exists, remove the Caddy `@router_buy` block
   and `sudo systemctl reload caddy`.
2. **Confirm the pause:** `POST /api/runs` with a paid scenario answers 503 `demo_paused`; `GET /v1/witness` says
   `"admission":"off"`; `POST https://witness.subethalabs.com/v1/private/quotes` answers 404 from Caddy.
3. **Drain:** no demo run or agent call in progress (`/api/status`), every witness execution terminal (no record in
   `admitted`, `started`, `session_done` or `proving` under `/var/lib/proof-of-call-witness/executions`), and the
   latest private purchase's Router deadlines (`sessionBy`, `attestBy`) passed.
4. Restart the Router; check it (step 3's checks); then undo 1 in reverse order (Caddy block back, then the
   environment lines, then a restart of the live service).

The journal is never replaced.

**When requester-executor sessions are possible** (the deployed build has the mode and `WITNESS_REQUESTER_EXECUTOR`
is `restricted` or `1`), the four steps above cut paid sessions as written: step 1's restart and its Caddy reload
end attached streams, and step 4 opens purchases before the last restart. They are then applied with these rules
(the mechanism — the pause file and the drain read — is in "Before restarting the live service" of the
requester-executor rollout; not yet run on the host):

- **Before step 1:** that section's planned-maintenance order up to drain-complete (`withdraw`, the purchases
  already made past their session deadlines, `pause`, drain-complete). Not "attached = 0". Step 1's removal of the
  `@router_buy` block then closes purchases for callers the file does not reach (direct Router callers,
  witness-executor requesters); its Caddy reload comes after drain-complete, so it cuts nothing.
- **The pause file stays in place, with the content `pause`, through every restart and reload of this procedure**,
  until the very end. It is a file, so the restarts do not lift it.
- **In step 1, additionally set `WITNESS_REQUESTER_EXECUTOR=0`** (note the stage it had), so that the mode is off
  as well as paused across the restarts in between.
- **Step 3's drain additionally requires** `"drainComplete": true` in the drain read. After step 1's restart read
  it again: the pause file is still there, so it must again say `"pause":"pause"` and `"drainComplete": true`.
- **Step 4's undo order is replaced by:** restart the Router and check it; put the environment lines back
  (`LIVE_DISABLED`, `WITNESS_ENABLED`, and `WITNESS_REQUESTER_EXECUTOR` at the stage noted) and restart the live
  service — it comes up still paused; check it; remove the pause file and verify with the drain read
  (`"pause":"none"`, the stage noted) that session admission is back;
  **then, last, the Caddy `@router_buy` block back and the reload.** Purchases are opened only when everything
  behind them is in its final state; at that reload no purchase exists that could have a session.
- **Worker-executor grants** (once a build serves them and `WITNESS_WORKER_EXECUTOR` is `restricted` or `1`;
  built in tasks WS1 and WS2, not yet run on the host): the same rules, with `WITNESS_WORKER_EXECUTOR` set to `0` and
  noted beside `WITNESS_REQUESTER_EXECUTOR`, and the wait before `pause` covering registered grants as well (see
  "Worker-executor rollout", "Planned maintenance on the witness").

### 0. Look before changing anything (read-only)

1. Record: the units' state (`systemctl status poc-router proof-of-call-live caddy`), the listening ports
   (`ss -ltnp`), the Router checkout's commit and its journal path (`ROUTER_JOURNAL_PATH` in its start script), the
   lab binary's sha256 (`sha256sum "$SUBETHA_ZKTLS_DELIVERY_BIN"`) and the Router's pinned hash, the deployed commit
   of this repository, and the budget file's figures. Nothing below may lower the budget's `spentLifetime`.
2. Disk and memory headroom (`df -h /srv /var/lib /run`, `free -m`): `/run` is the tmpfs that holds the
   per-execution directories.

### 1. Backups — owner go-ahead required

Copy, with a UTC timestamp suffix, keeping the originals in place: `/etc/proof-of-call-live.env`,
`/etc/systemd/system/proof-of-call-live.service`, `/etc/caddy/Caddyfile`, `/srv/poc/start-router.sh`,
`/etc/systemd/system/poc-router.service`, `/var/lib/proof-of-call-live/budget.json`, and a copy of the Router's journal
file(s). The copies are for reading only: **a payment journal is never restored over a newer one**, in rollback or
otherwise (a restored journal forgets purchases that were made).

### 2. Build the witness Router at merged main — owner go-ahead required

1. In a **new** directory next to the current Router checkout (for example `/srv/poc/router-<commit>`), check out
   `subetha-router` `main` at a commit that contains PR #235 (payer recorded on the private purchase's settle row;
   facts-only listener), record the commit, install its dependencies and build it the same way as the current
   checkout. The current checkout stays untouched for rollback.
2. Run the Router repository's own tests there if its build steps include them; a failure stops the rollout here.
   On the demo host (c7g.xlarge) the full suite takes about 12.5 minutes and loads all 4 vCPUs. Known host-specific
   failures (2026-12-04, at 9f111c3 AND at the previously deployed 683f970 alike, so not a regression): 3 tests of
   `tests/wire/guarded-transport.test.ts` (T-A3/T-A6/T-A8: the system resolution of `localhost` gives no decoy here)
   and 5 tests of `tests/wire/router-cli.test.ts` / `tests/wire/http-contract.test.ts` that time out at 5 s.
   `handover-restart` and `router-drain` failed once under full-suite load and passed when re-run. Compare any
   failure against the same test files at the deployed commit (in a scratch clone, not the rollback checkout): the
   rollout continues only if every failure of the new build also fails identically at the deployed commit on this
   host, or passes when its file is re-run alone; any other failure stops it here.

### 2b. (Optional) Switch the lab binary — owner go-ahead required

Only if the new public zkTLS build is used instead of the current Linux arm64 `delivery` (sha256 recorded in step 0):
put the new binary next to the old one (do not overwrite it), point the Router's pinned binary hash at the new
binary's sha256 and `SUBETHA_ZKTLS_DELIVERY_BIN` (this service, and therefore the witness executor too) at the new
file, and set `WITNESS_EXECUTOR_VERSION` to the new hash. The Router and this service must always name the same file.
Run the offline bench of the deployment notes once with the new binary before using it. Skipping this step keeps the
current binary; nothing else depends on it.

### 3. Switch the Router — owner go-ahead required

1. Add the lines of `live/deploy/poc-router.witness.env.example` to the start script: `ROUTER_PRIVATE_FACTS_PORT=8511`,
   and the shared witness principal in `ROUTER_PRINCIPAL_TOKENS` (a principal of its own, never the demo's
   `SUBETHA_ROUTER_PRINCIPAL`; its token is published by design, C6). The journal path stays the same. On the demo
   host the token is generated into `/srv/poc/secrets/witness-principal.token` (poc, 0600) and read by the start script
   like the demo's token (`ROUTER_PRINCIPAL_TOKENS="owner:$TOKEN,witness-public:$WTOKEN"`).
2. Point the unit's `WorkingDirectory=` AND the start script's own `cd` at the new build; point `SUBETHA_ROUTER_DIR` in
   `/etc/proof-of-call-live.env` at the same checkout (the demo's requester tool imports the Router's client from it).
3. With the prerequisites of "Before every Router restart" met (here: demo paid work paused and drained; the witness
   does not exist yet): `sudo systemctl restart poc-router`, then lift the demo pause.
4. Check (read-only): `ss -ltnp` shows the Router on `127.0.0.1:8510` and `127.0.0.1:8511` and nowhere else;
   `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8511/` is `404` (the main listener answers the facts path
   without credentials with `401`, as any unknown authenticated path); the Router's `listening` line names
   `"factsPort":8511`; the journal file is the same file (same inode) and
   has grown, not been replaced; one demo `refused` run and one `verified` run through the public demo address still
   end as before.

### 4. Deploy this repository with the witness off — owner go-ahead required

1. At a moment with no demo run in progress, `sudo systemctl stop proof-of-call-live` FIRST (the dependencies change,
   e.g. `viem`, and `npm ci` replaces `node_modules` under a running service); then check out the commit to deploy in
   `/srv/poc/poc` and `npm ci`. Do 2–4 below while it is stopped and start it at the end of 4 (the public demo was
   down about 6 s on 2026-12-04).
2. `sudo install -d -o proofofcall -g proofofcall -m 0700 /var/lib/proof-of-call-witness`; install the catalogue
   file (`/srv/poc/witness-catalogue.json`, readable by `proofofcall`) **without the example's zUSDC `inbound`
   entries**: delete every entry with `"asset": "zusdc"` (the USDC entry may stay or the whole `inbound` member may
   be dropped; both mean the same). Installed with them and without a matching `WITNESS_RESTRICTED_PROFILES`, the live service does not start (a
   build with the requester-executor mode exits with status 2). Those entries show the restricted zUSDC stage and are installed only in step 7
   of the zUSDC rollout below, with real profile ids, the real Provider id and the restriction settings together. Each profile must be a full paid-API entry
   (`id`, `host`, `path`, `profileId`, `upstream` terms, as in the example): the gateway serves the file as is, and
   `poc mcp` (and, from 2026-12-05, `poc setup`) refuses a catalogue of bare profile ids
   (`witness_catalogue_unreadable`; found in T7). The catalogue is read at start: restart the service after changing it.
3. Append the witness lines of `live/deploy/proof-of-call-live.witness.env.example` to `/etc/proof-of-call-live.env`
   with **`WITNESS_ENABLED=0`** and the real `WITNESS_ROUTER_RECIPIENT`, `WITNESS_EXECUTOR_VERSION` (the bare 64-hex
   sha256, no prefix: see the example's comment) and `WITNESS_SLOT_PRINCIPALS` (the witness principal's token hash;
   without it every requester stops at its slot reservation).
4. Install `live/deploy/proof-of-call-live.service` (compare it with the installed unit first: the demo lines must be
   the ones the host runs today, e.g. `CPUQuota`, `TimeoutStopSec`),
   `sudo systemd-analyze verify /etc/systemd/system/proof-of-call-live.service`, `sudo systemctl daemon-reload`, and
   `sudo systemctl start proof-of-call-live` (it was stopped in 1).
5. Check (read-only): the journal shows `live: witness gateway started (recovered: …)` (on a first start every count
   is 0) and `live: witness gateway listening on 127.0.0.1:8610 (admission off)`, then the demo's own `listening`
   line. `refused to start (cgroup_not_alone | cgroup_unreadable | owner_lock_held | recovery_failed)` means the
   witness did not start: it opens no listener and the shared scheduler is fenced, so the demo's verified runs and
   agent calls refuse with `lab_unavailable` (nothing is paid; the `refused` scenario still runs) until an operator
   has looked and restarted. Stop here and look; to give the demo back its paid runs meanwhile, unset `WITNESS_PORT`
   and restart. Then:
   `curl -s -H 'Host: witness.subethalabs.com' http://127.0.0.1:8610/v1/witness` describes the witness;
   `ls -ld /run/proof-of-call-witness` is `drwx------ proofofcall`; `systemctl show proof-of-call-live -p LimitCORE`
   is 0; `curl -s http://127.0.0.1:8600/healthz` answers; the budget file's figures are those of step 0 plus step 3's
   check run (never lower); one demo
   `verified` run ends as before.

### 5. The T2c real run, through an SSH tunnel only — owner go-ahead required

Nothing is public yet (no Caddy site for the witness origin). The owner's requester reaches the gateway and the
Router's main listener through an SSH tunnel to the same local ports (`-L 8610:127.0.0.1:8610 -L 8510:127.0.0.1:8510`);
the gateway's default Host allowlist accepts `127.0.0.1:8610`. The 7.3 texts still name the origin
`https://witness.subethalabs.com` (`WITNESS_ORIGIN`). This spends test USDC (one or two calls).

The requester keeps `https://witness.subethalabs.com` as its witness origin (every view must name it) and only its
transport address is the tunnel (`http://127.0.0.1:8610`); at `task/witness-requester` 085db88 the requester CLI has
no `--witness` flag yet, so the run uses `WitnessTransport` with a `fetch` that maps the origin to the tunnel. A
requester that runs on the host itself (loopback, the host's own funded test key, nothing copied off the host) is an
equivalent alternative and is what was done on 2026-12-04. Known interop gap: the gateway answers an accepted
`POST /v1/executions` with `202`, which that requester records as `unknown:http_202` (it accepts 200/201); it then
reads (`GET`) and completes normally.

1. Set `WITNESS_ENABLED=1`, restart the service (no demo run in progress). Admission is now on, reachable only
   through the tunnel.
2. **One session and prove:** one witness execution from the owner's requester: quote and purchase through the
   tunnelled Router, `POST /v1/executions`, then `GET /v1/executions/{paymentId}` until `bundle_ready`; the
   requester attests and verifies. Save the views (no headers, no owner key) and the journal lines.
3. **One re-prove from saved session output (C5, AT-5):** a second execution; when its view shows `proving` (the
   session is done, the proof is running), kill the service's main process:
   `sudo systemctl kill --kill-whom=main --signal=SIGKILL proof-of-call-live`. systemd kills the rest of the control
   group and restarts the unit (`Restart=on-failure`); `RuntimeDirectoryPreserve=restart` keeps the session output.
   The journal then shows `owner_lock_taken_over` and `recovered: {… "reprove":1 …}`; the execution ends
   `bundle_ready` and the requester attests and verifies it. If the kill lands outside `session_done`/`proving`, the
   recovery rules of design 5.3 apply (e.g. `started` → `failed{interrupted}`, never re-run) and the step is repeated
   with a new purchase only with the owner's go-ahead (it spends again).
4. Set `WITNESS_ENABLED=0` and restart again before the next step.

### 6. The worker service — owner go-ahead required

1. `sudo useradd --system --no-create-home --shell /usr/sbin/nologin pocworker`;
   `sudo install -d -o pocworker -g pocworker -m 0700 /var/lib/proof-of-call-worker /etc/proof-of-call-worker`.
   The repository checkout must be readable by `pocworker`; nothing else of the host's secrets is.
2. Put the worker's identity key file at `/etc/proof-of-call-worker/identity.json` (owner `pocworker`, mode 0600).
   Its address must be the ENS address record (set `WORKER_EXPECTED_ADDRESS` to enforce it at start).
3. Write `/etc/proof-of-call-worker.env` (root, 0600) from `live/deploy/proof-of-call-worker.env.example`:
   `WORKER_ENDPOINT=https://witness.subethalabs.com/worker/mcp` exactly (the ENS `agent-endpoint[mcp]` record), the
   ENS name, the brain, and the model credential. Nothing from `/etc/proof-of-call-live.env`.
4. Install `live/deploy/proof-of-call-worker.service`, `sudo systemctl daemon-reload`,
   `sudo systemctl enable --now proof-of-call-worker`.
5. Check (read-only): its log line names the signer address (equal to the ENS address record), the endpoint and
   `listening on 127.0.0.1:8790`; `ss -ltnp` shows it on loopback only; `systemctl show proof-of-call-worker -p User`
   is `pocworker`.

### 7. The Caddy site block — owner go-ahead required (public exposure)

1. Add the two log-filter lines and the site block of `live/deploy/witness.Caddyfile` to `/etc/caddy/Caddyfile`
   (the demo block is not changed; the file's two further filter lines and then its `@gateway_session` block are
   added later, in the requester-executor rollout below, and its grant filter line and `@grant_*` blocks later
   still, in the worker-executor rollout). `sudo caddy validate --config /etc/caddy/Caddyfile`, then
   `sudo systemctl reload caddy`.
2. Check from outside the host (read-only, admission still off):
   - routed: `GET https://witness.subethalabs.com/v1/witness` (200, `"admission":"off"`);
     `POST /v1/executions` with an empty body (400 from the gateway, not from Caddy); `POST /v1/private/quotes`
     without credentials (401 from the Router); `GET /v1/purchases/x` without credentials (401);
     an MCP `initialize` to `POST /worker/mcp` (answered by the worker);
   - not routed (404 from Caddy): `/internal/v1/private/purchases/x/facts`, `/v1/routes`, `/v1/quotes`,
     `/x402/v1/handover`, `GET /v1/private/quotes`, `POST /v1/purchases/x`, `/v1/private/purchases/../x/record`
     (with `curl --path-as-is`),
     `/mcp`, `/worker/mcp/x`, `/healthz`, `/`, and the normalization variants (with `curl --path-as-is`):
     `/V1/witness`, `/WORKER/MCP`, `/internal/../worker/mcp`, `/v1/./witness`, `//v1/witness`,
     `/v1/executions%2Fx`, `/v1/witness?x=1`;
   - not reachable: ports 8510, 8511, 8600, 8610, 8790 from outside (connection refused or timed out);
   - a body larger than the route's limit is refused by Caddy (413);
   - the per-address limit counts the real address whatever `X-Forwarded-For` the client sends (as for the demo).
   - the access log (if any) holds no `X-Router-Owner-Key`, `Authorization` or request URI.

### 8. Enable — owner go-ahead required

1. Set `WITNESS_ENABLED=1`, restart the service (no demo run in progress). First for the owner's requester only (the
   remote-requester tests of the tasks document: AT-1, AT-2, AT-3, AT-5, AT-9), then for `/hire` sponsored traffic.
2. Watch on the first executions: `systemctl status proof-of-call-live` (memory peak), the journal's witness lines, and
   that demo runs keep ending as before.

### Rollback (each step: owner go-ahead required; journals and stores are always kept)

**When requester-executor sessions are possible** (`WITNESS_REQUESTER_EXECUTOR` is `restricted` or `1`): every
restart of the live service and every Caddy reload in the steps below (steps 1, 2, 4 and 5) is done only after the
pause file and drain-complete of "Before restarting the live service" in the requester-executor rollout; the pause
file stays through all of them; `WITNESS_REQUESTER_EXECUTOR=0` is set with the first restart; and whatever is opened
again afterwards is opened in that section's order, purchases last. `WITNESS_ENABLED=0` does not stop that mode: it
stops slots and executions only. (Without the pause file and the status port configured these steps can cut a
paid session, as that section says.)

1. **Admission off** (first, and usually enough): `WITNESS_ENABLED=0`, restart the service at a moment with no demo
   run in progress. New `POST /v1/executions` and slots are refused; an existing execution's `POST` retry and every
   authenticated `GET` still answer; executions already admitted finish through the scheduler (an ordinary stop
   waits for them up to `TimeoutStopSec`); restart recovery takes care of the rest (5.3). Keep the Caddy site, the
   worker and `WITNESS_PORT` as they are, so that requesters can still fetch their bundles.
2. **No new purchases on the witness origin:** remove the `@router_buy` block (quotes, purchases) from the site and
   reload Caddy. Keep attest, record and status, the gateway paths, until every purchase made through the witness has
   passed its Router deadlines.
3. **Worker off:** `sudo systemctl disable --now proof-of-call-worker`. Its task store stays in
   `/var/lib/proof-of-call-worker`.
4. **The witness gone from the service** (only after the retention period stated by `GET /v1/witness`: bundles 7 days,
   records at least 90 days, `recordMinDays: 90`; the witness deletes no record, `recordsEvicted: false`, so the
   records stay in the data directory after this step too): unset `WITNESS_PORT` (the gateway is no longer mounted; the demo runs as before, without the
   shared scheduler), restart; then remove the Caddy site. `/var/lib/proof-of-call-witness` is kept (archive it; never
   delete it as a fix).
5. **The Router** (only with the prerequisites of "Before every Router restart" met: demo paid work and witness
   admission paused, `@router_buy` removed, every purchase finished and past its deadlines): unsetting
   `ROUTER_PRIVATE_FACTS_PORT` and restarting removes the facts listener (the gateway's new admissions then fail closed
   with `final_order_unavailable`). Going back to the pre-#235 Router build is done
   only if the Router repository states that the older build reads a journal the newer one has written (the payer is
   a new field on the settle row); otherwise the newer build stays. The journal itself is never replaced by a backup.
6. **The lab binary** (if 2b was done): point the Router's pinned hash and `SUBETHA_ZKTLS_DELIVERY_BIN` back to the
   old file together, never one without the other.

### Known interactions and open points

- **The Router's own limits are shared.** The demo paces against its own notes (`router-usage.log`); witness
  purchases on the same Router are not in those notes. A Router refusal of a demo quote happens before signing and
  costs nothing, but demo runs may be refused more often while the witness is busy.
- **The published witness principal** shares the Router's per-principal limits among all outside requesters (C6).
- **The Router's canonical base URL** on the host is its loopback address; whether outside requesters need the quote
  documents to name the witness origin instead is checked in step 5 (T7) before step 8.
- **Steps 0–5 were run on the demo host on 2026-12-04** (Router 9f111c3, this repository 21d30bf, current lab binary
  kept); steps 6–8 and the Caddy file have not been run. `caddy validate` (step 7) is still that file's first check.
- **Steps 6–8 were run on 2026-12-04 17:38–17:47 UTC** (this repository 1534150): worker service as `pocworker`
  (it reads the checkout through an ACL, `setfacl -R -m u:pocworker:rX /srv/poc/poc` plus `u:pocworker:x` on
  `/srv/poc`, and default ACLs on the checkout's directories; no group membership, so the Router checkouts and
  `/srv/poc/secrets` stay closed to it); the Caddy site validated and every check of step 7 passed from outside;
  admission on for the `witness-public` slot principal. T7 (a remote requester on the owner's laptop, ENS hire) ended
  with 2 of 2 calls verified through the public origin (`evidence/witness-t7-20261204T174746Z.md`), so the Router's
  loopback canonical base URL did not stop an outside requester.
  T2c timings on c7g.xlarge: one execution admitted → `bundle_ready` in about 9 s (session about 1 s, proof about
  7–8 s); with a SIGKILL of the main process during `proving`, recovery re-proved from the saved session output
  (`owner_lock_taken_over`, `reprove:1`) and the execution ended `bundle_ready` about 16 s after admission.

## Variant D rollout (sub-workers; `/hire` nested option) — owner go-ahead required for each host step

Variant D (specs/delegated-d.md) lets the hired worker ask the requester to hire one sub-worker. The requester (here the
sponsored `/hire` requester, or `poc serve` on the Mac) resolves the sub-worker by its configured ENS name, pays and
verifies its calls itself, charges them to the budget tree, and hands the verified result to the root worker. Nothing
of this is on until the steps below; with `HIRE_DELEGATED_ENABLED` unset `/hire` is unchanged.

1. **The sub-worker `worker-01.subetha-agents.eth`.** Its own key and ENS records (address = the key's address,
   `agent-endpoint[mcp]` = `https://witness.subethalabs.com/worker-01/mcp`). As in step 6 of the witness rollout, with
   its own user `pocworker01`, `/var/lib/proof-of-call-worker-01` and `/etc/proof-of-call-worker-01/identity.json`
   (0700/0600, owned by `pocworker01`), `/etc/proof-of-call-worker-01.env` from
   `live/deploy/proof-of-call-worker-01.env.example` (`WORKER_PORT=8791`, `WORKER_BRAIN=scripted`: deterministic, no
   model credential), and the unit `live/deploy/proof-of-call-worker-01.service`. Check: its log names the signer
   address (= the ENS address record), the endpoint, and `listening on 127.0.0.1:8791`.
2. **The Caddy route.** Add the `@worker01` block of `live/deploy/witness.Caddyfile`, `caddy validate`, reload. Check
   from outside: an MCP `initialize` to `POST /worker-01/mcp` is answered by worker-01; `/worker-01/mcp/x`,
   `/WORKER-01/MCP` and port 8791 are not reachable.
3. **The root worker gets a delegation-capable brain.** In `/etc/proof-of-call-worker.env` of the research worker
   (`research.subetha-agents.eth`): `WORKER_BRAIN=sub-hire` for the demo (deterministic: asks the requester to hire the
   first child name it is allowed, once, and answers with that sub-worker's quoted claims; when no sub-hire is allowed,
   or the hire is refused, it calls the APIs itself) — or keep `WORKER_BRAIN=anthropic-api`, whose model loop also
   offers the `hire` action whenever the requester's terms allow one. Optional: `WORKER_CHILD_WAIT_MS` (how long the
   worker waits for the sub-worker's result). Restart `proof-of-call-worker` at a moment with no hire running. A
   default (non-nested) hire is unaffected: without delegated terms the `sub-hire` brain behaves like `scripted`.
4. **Enable the nested option on `/hire`.** In `/etc/proof-of-call-live.env` (lines of
   `live/deploy/proof-of-call-live.hire.env.example`): `HIRE_DELEGATED_ENABLED=1`,
   `HIRE_CHILD_NAMES=worker-01.subetha-agents.eth`, optionally `HIRE_DELEGATED_NAMES` (default: `HIRE_DEFAULT_NAME`),
   `HIRE_CHILD_MAX_CALLS` / `HIRE_CHILD_TOTAL_MAX_ATOMIC`, and `worker-01.subetha-agents.eth` in
   `HIRE_OPERATED_NAMES`. Restart `proof-of-call-live` (no demo run or hire in progress). Check: `GET /api/hire` shows
   `delegated.enabled: true, available: true`; a nested hire reserves the root's whole cap, and on `done` its view shows
   the tree, the sub-worker's call verified, the root's claims citing it, and the reservation settled to the sum of the
   ledgers (root plus `children/<childTaskId>/`).
5. **The real nested hire from the Mac (`poc serve`).** With the toolkit set up against the witness (`poc setup …`,
   plus `--child-names worker-01.subetha-agents.eth`), start the requester service and leave it running:
   `poc serve` (one terminal). Then, from another terminal (or through `poc mcp` on the same data directory):
   `poc serve submit --name research.subetha-agents.eth --task "<question>" --apis <catalogue api id> --per-call 20000
   --total 40000 --max-calls 2 --expires-min 30 --delegated --max-children 1 --child-names worker-01.subetha-agents.eth`,
   then `poc serve status <taskId> --wait 50` (repeat until `done` or `failed`) and `poc serve result <taskId>`; `poc audit <taskId>` re-checks the
   whole tree. Every payment is signed by the Mac's requester with its own funding key (Base Sepolia test USDC).

Rollback: `HIRE_DELEGATED_ENABLED=0` and restart the live service (nested hires already done stay readable); put the
research worker's `WORKER_BRAIN` back; `systemctl disable --now proof-of-call-worker-01` and remove the Caddy block.
Journals, stores and the sub-worker's key are kept.

## Requester-executor rollout (Verifier sessions) — owner go-ahead required for each host step

In requester-executor mode (specs/requester-executor-design.md) the requester's own machine runs the executor and the
proof. The witness host only carries an opaque byte stream between that executor and the purchase's Verifier, on one
more route of the existing witness origin: `GET /v1/verifier-sessions/{paymentId}` (with an HTTP/1.1 Upgrade: the
attach; without: the authenticated read of the session's state). **No new public port, no firewall or security-group
change, no new DNS record or certificate**; the host runs no executor and no proof for such a call (no scheduler
ticket), while the Router still keeps the purchase on the host. Nothing of this section has been run on the host.

**Status of what this section says about the service.** The gateway side is built (tasks B1, B2; this repository
at `fa555a2` or later): the settings, the list formats, the answers, the fields of `GET /v1/witness`, the pause
file and the drain read below are as the header of `witness/src/main.ts` documents them and as its tests show them
on the development machine (macOS). **Through Caddy:** task B3 ran the stream through a second,
isolated Caddy v2.11.9 process on the demo host, on loopback, with the host's `servers` options and the template's
site block (`evidence/requester-executor-b3-caddy.md`; result: pass for transport compatibility, production
acceptance pending). There a session with idle gaps of 28 s ran to the front's 180 s lifetime. The gateway
configures a 30-second HTTP request timeout; after upgrade, the relay enforces its own idle and lifetime limits.
**Not yet shown, and established only in step 3a (task F1):** the host's own Caddy instance on port 443 over a
public network path, the live service as started by `witness/src/main.ts` behind it, and the pinned real binary's
full session. If the deployed commit is a later one, compare the header again before use.

Files (no secrets; placeholders in `<...>`):

| File | What changes |
|---|---|
| `live/deploy/witness.Caddyfile` | two more lines in the global log filter (`request>headers>X-Subetha-Session-Request delete`, `resp_headers>X-Subetha-Session-Nonce delete`), installed and verified first; then the `@gateway_session` block in the witness site (with `stream_close_delay 200s`) |
| `live/deploy/proof-of-call-live.witness.env.example` | the gateway lines of the mode: `WITNESS_REQUESTER_EXECUTOR`, `WITNESS_REQUESTER_EXECUTOR_PAYERS`, `WITNESS_RESTRICTED_PROFILES`, `WITNESS_VERIFIER_SESSIONS`, the optional `WITNESS_SESSION_MAX_BYTES`, the pause file's `WITNESS_SESSION_PAUSE_FILE` and the drain read's `WITNESS_SESSION_STATUS_PORT` |
| `live/deploy/witness-catalogue.example.json` | optional `inbound` entries per profile. A catalogue without them keeps meaning "USDC on the profile's own `profileId`". **Its zUSDC entries are not installed in this rollout** (zUSDC rollout, step 7) |

The live service mounts the stream on the witness gateway's existing loopback listener (8610); the unit file stays
as it is. One more loopback port is used: `WITNESS_SESSION_STATUS_PORT` (the example uses 8611), a listener of its
own bound to 127.0.0.1 only, for the operator's drain read. Like 8511 it is **never proxied by Caddy and never
opened in the security group or the firewall**. Requests with an unaccepted Host or any of the checked
forwarding headers receive 404. Keep this listener unproxied; these checks do not prevent every possible proxy
configuration.

**A configuration the gateway refuses stops the whole live service, the public demo included.** A value of
`WITNESS_REQUESTER_EXECUTOR` other than `0`, `restricted`, `1`; a list entry that is not in the format below; a
catalogue whose entries marked `"restricted": true` are not exactly `WITNESS_RESTRICTED_PROFILES`; a pause-file
path that is not absolute; a byte cap above 8388608: the process logs one `witness: …` line naming the variable
(never its value) and exits with status 2, and systemd then restarts it into the same refusal. **Check the journal
after every start in this section**, and keep the backup of the environment file at hand. A status port that is
set and cannot be opened is different: the witness alone refuses to start (`session_status_listener_failed`; no
witness listener, the demo's paid lab work off), as for the other refusals of step 4.5 of the witness rollout.

List formats (both read at start): `WITNESS_REQUESTER_EXECUTOR_PAYERS` is EIP-55 addresses (mixed-case checksum)
separated by commas, spaces around an entry ignored, no quotes, no JSON, at most 64, no duplicates. Addresses must
match their canonical EIP-55 spelling. Lowercase spellings are rejected when the canonical spelling requires
uppercase letters. `WITNESS_RESTRICTED_PROFILES` is Router profile ids (1 to 64 of
`A-Z a-z 0-9 . _ -`) separated by commas, at most 64, no duplicates. Unset or empty means none.

### The stages

`WITNESS_REQUESTER_EXECUTOR` sets the stage. It is read at start, so every change of stage is an edit of
`/etc/proof-of-call-live.env` and a restart of the live service — each one a separate owner go-ahead, at a moment
with no demo run in progress, and **always through "Before restarting the live service" below once a session can
exist** (from stage `restricted` on): a restart cuts whatever is attached.

| Stage | Value | What the witness does | What `GET /v1/witness` says | Entered only after |
|---|---|---|---|---|
| Deployed, off | `0` (default) | a new attach answers `503 mode_off`; the state read and every execution route answer as before | `modes` without `requester-executor` | the code merged and deployed |
| Restricted acceptance | `restricted` | a session only for a payer on the allow-list; everyone else gets `503 mode_off`, exactly as when the mode is off | the mode under `modesRestricted` (not under `modes`), and `restricted: { modes, profiles, payers }` | task B3's result (recorded: pass on an isolated Caddy of the host's version, `evidence/requester-executor-b3-caddy.md`), the local real-binary run (RT-14) is recorded, the Caddy route is in place (step 2), and the owner's go-ahead. It starts with commissioning (step 3a); other participants and the counted paid run come only after the host stream checks passed there |
| General availability | `1` | sessions for every payer who owns the purchase (restricted profiles stay restricted) | the mode under `modes` | the first paid run (A-2, RT-15) recorded, and the owner's go-ahead; the toolkit release that makes the mode the default follows it, and its publication is the owner's |

A stage is never skipped. A local run that was only partly met stays stated as incomplete wherever a stage is
claimed, until the paid run has shown the rest.

### Before restarting the live service (from stage `restricted` on)

A restart ends every stream and every attach in progress: the session is recorded `failed` with the reason
`interrupted`, is never dialed again, keeps its claim, and its call ends not verified on the requester's side
**although it was paid**. Looking ("nothing is attached right now") is not a drain: the process keeps admitting until
it stops, and an attach that is still being authenticated or dialed is in no count of attached sessions.

**The mechanism** (as built; the header of `witness/src/main.ts` is the reference):

- **The pause file, in two steps selected by its content.** Its path is the value of
  `WITNESS_SESSION_PAUSE_FILE` (absolute). The gateway reads the file at the start of every attach and for every
  `GET /v1/witness`; nothing is cached.
  - content `withdraw` — exactly those eight bytes, or followed by exactly one line feed (`printf 'withdraw\n'`):
    `GET /v1/witness` stops offering the mode (it is published as at stage `0`), so an updated toolkit, which reads
    the description before every quote, buys nothing more in this mode. **Sessions are still admitted as the stage
    says**, so purchases already made still get theirs.
  - anything else is `pause` (fail closed): the content `pause`, any other content, an empty file, a path that
    exists but cannot be read. Nothing is trimmed: a leading or trailing space, a carriage return or a second line
    feed after `withdraw` is `pause`. As `withdraw`, **and a new attach is refused `503 mode_off`** — the same
    answer as at stage `0` — before anything is looked up.
  - In both, the state read, every stream already attached and every attach whose complete header block was
    accepted before the file changed continue. The file **survives restarts** and its effect ends **only when the
    file is removed**.
  - Because an unreadable path counts as `pause`, the directory of the pause file must be one the service's user
    can enter and read; otherwise session admission is paused from the first start although no file exists. The
    drain read shows it (`"pause"` must be `"none"` in normal operation).
- **The drain read**, on the host only:

  ```bash
  curl -s http://127.0.0.1:<WITNESS_SESSION_STATUS_PORT>/v1/session-drain
  ```

  answers JSON with counts and fixed codes only: `pause` (`none`, `withdraw` or `pause`), `stage` (`off`,
  `restricted`, `on`), `admissionsInProgress`, `activeSessions`, `drainComplete`, and `ended` / `refused` (counters since
  this process started: session ends recorded through the running gateway, and the gateway's admission refusals;
  front-level rejections and restart-recovered interruptions are not in them). `drainComplete` is true exactly when `pause` is
  `pause` **and** both counts are 0. **Only `"drainComplete": true` ends a drain.** "Attached sessions: 0" does
  not.
  - **`stage` is the requester-executor mode's stage** (`WITNESS_REQUESTER_EXECUTOR`) and nothing else; the
    worker-executor stage (`WITNESS_WORKER_EXECUTOR`) is not in the drain read. **The counts and counters cover
    both modes:** `admissionsInProgress` counts grantee attaches with the payer ones, `activeSessions` grantee
    sessions with the payer ones, `ended` the ends of both, and `refused` the attach refusals of both (a refused
    registration, `POST /v1/verifier-grants`, is not counted; a registration in flight is in neither count). So
    `"drainComplete": true` is the drain of both modes at once, and it is the only thing that establishes it.
  - An admission in progress is a request from its **complete header block** until its authentication has settled
    and its dial is over. A session is active from its capacity unit until its record is terminal; there is no gap
    between the two counts.
  - Not counted, and not held by a drain: a connection whose header block is still incomplete. It has claimed
    nothing: if the service restarts under it the requester sees a failed connection and its state read answers
    `404 session_not_found`; if it completes under `pause` it is refused.

**What `withdraw` does not cover:** a caller that never reads the description (someone using the Router directly
with the published principal). Such a caller can still buy after `withdraw`, and after `pause` its attach is
refused: paid, not verified, nothing refunded. The gate for those callers, and for witness-executor calls, is
outside this file and is not a run-time one: removing the Caddy `@router_buy` block (quotes and purchases of both
modes; a Caddy reload) and `WITNESS_ENABLED=0` (the witness-executor requester's slot reservation is refused before
it buys, nothing is paid; a restart of the live service). Both are applied **after** drain-complete, where the
existing procedures use them ("Before every Router restart"); neither is needed for the toolkit path, which no
longer depends on what a Caddy reload does to attached streams.

**How the file is written, for both transitions** (nothing → `withdraw`, `withdraw` → `pause`): never by
redirecting output onto the configured path. A redirection creates or truncates the file first, and an empty file
means `pause`: in that instant an attach that should still be admitted is refused although its purchase was paid.
Write the complete content to a temporary file **in the same directory**, then rename it onto the configured path
(`mv` within one directory is an atomic rename): the gateway sees either the old state or the complete new one.
Removing the file at the end is a plain removal.

**Planned maintenance, in this order:**

1. **Withdraw:** put `withdraw` in place (temporary file, then rename). Confirm: the drain read says
   `"pause":"withdraw"`; `GET /v1/witness` no longer offers the mode (`modes` without it; no `modesRestricted`
   entry for it); a state read still answers.
2. **Let the purchases already made reach their sessions:** wait until the session deadline (`sessionBy`) of every
   purchase made before the confirmation in 1 has passed — the deadlines observed in the Router's own records of
   the latest purchases, or the Router's configured session timeout counted from that confirmation, read from its
   configuration. Not a guessed figure. Until then their requesters can still attach and finish.
3. **Pause:** put `pause` in place the same way (temporary file, then rename). Confirm: the drain read says
   `"pause":"pause"`; a state read still answers. (A new attach now answers `503 mode_off`.)
4. **Wait for `"drainComplete": true`** in the drain read. Nothing else counts.
5. **Restart** the live service (or reload Caddy). The file is still there afterwards, so the service comes up
   paused.
6. **Resume, explicitly:** after the checks of the step that needed the restart, **remove the file**, and verify
   that admission is back: the drain read says `"pause":"none"` and the `stage` expected, and `GET /v1/witness`
   offers the mode again as the stage in the environment file says (`modes` at `1`, `modesRestricted` at
   `restricted`). Where the file is
   kept on purpose (a rollback, a longer maintenance), say so in the record instead; it is never left in place by
   omission. Where the procedure had also closed purchases at Caddy, **the `@router_buy` block is restored last**,
   after this.

What remains after this order, stated exactly: a toolkit call that read the description before step 1 and whose
purchase was made after the purchases looked at in step 2 (or whose attach comes after its own session deadline
anyway); and every caller that does not read the description. Their attach after step 3 is refused although the
purchase was paid.

This order **reduces the loss that maintenance itself causes. It does not promise that a client which is slow, or
already late, still succeeds.**

**Without `WITNESS_SESSION_PAUSE_FILE` and `WITNESS_SESSION_STATUS_PORT` set in the deployed environment there is
no drain**: an ordinary stop of the service does not wait for sessions (it waits for other work in progress, such
as admitted executions, and exits when that is done), so a rollback or a stage change by restart can cut a paid
session and does not demonstrate the rollback requirement
(O-2, A-9: attached sessions finish). Both are therefore set from the first deployment (step 1). The procedure
itself has been exercised by the gateway's tests only; its first run on the host is step 3a.

### 1. Deploy at `0` — owner go-ahead required

1. Read-only first, as step 0 of the witness rollout: the units' state, the deployed commit, the budget figures,
   and `caddy version` (the checks below were written for v2.11.9 with the global `servers` options of this page; a
   different version or different options is a reason to stop and repeat task B3's checks for that version: its
   results are for v2.11.9 with those options).
2. Back up `/etc/proof-of-call-live.env` and `/etc/caddy/Caddyfile` with a UTC timestamp suffix.
3. Deploy the commit as step 4 of the witness rollout (stop the service, check out, `npm ci`, start). Append the
   lines of the env example: **`WITNESS_REQUESTER_EXECUTOR=0`**; `WITNESS_VERIFIER_SESSIONS` equal to the witness
   Router's private `maxConcurrentSessions` (1 to 16); the two list variables unset;
   `WITNESS_SESSION_PAUSE_FILE` set to an absolute path in a directory the service's user can read and only the
   operator can write, **the file itself absent**; `WITNESS_SESSION_STATUS_PORT` set to a free loopback port
   (`ss -ltnp` first); `WITNESS_SESSION_MAX_BYTES` only if a cap below the protocol's 8 MiB per direction is
   wanted.
   **The installed catalogue (`/srv/poc/witness-catalogue.json`) is not changed in this step and holds no zUSDC
   entry**: `live/deploy/witness-catalogue.example.json` shows the later, restricted zUSDC stage as an illustration.
   A catalogue entry marked `"restricted": true` while `WITNESS_RESTRICTED_PROFILES` is unset is a start failure:
   the live service exits with status 2 and the public demo is down until it is corrected.
4. Check (read-only): the journal shows no `witness: …` configuration line and the witness gateway listening as
   before; the drain read answers `"pause":"none"`, `"stage":"off"`, both counts 0 (and from outside the host the
   status port is not reachable); `ss -ltnp` shows it on 127.0.0.1 only; `GET /v1/witness` through the
   public origin still describes the witness, with no `requester-executor` in `modes`, with `verifierSessions` (the
   published limits) and with the two disclosure keys of the mode (`requesterExecutor`, `sessionOnce`), which are
   published at every stage; a 0.1.2 toolkit still starts
   against it (`poc mcp` lists the APIs); one demo `verified` run ends as before.

### 2. The Caddy route — owner go-ahead required (public exposure)

**Reloads of Caddy: one policy.** Planned maintenance keeps the drain: every planned reload is done as below,
whatever task B3 observed. What B3 observed (`evidence/requester-executor-b3-caddy.md`, check 5 and section B, an
isolated Caddy v2.11.9) is the second line of defence, and its exact extent is:

- A stream keeps the `stream_close_delay` of the configuration **it was opened under**. Opened under the template's
  200 s, it was left untouched by forced reloads of an unchanged file, by a reload that changed the delay, and by a
  reload that removed the session route, and ended at the front's own 180 s lifetime.
- **Installing `stream_close_delay` for the first time does not protect streams opened before it**: such a stream
  was cut 34 ms after the reload that installed the line. Without the line, a forced reload cut the stream at once.
- **Removing the route and reloading does not end existing streams.** New attaches and state reads then get
  Caddy's empty `404`.
- So, once the delay is in place, **a reload of any kind is not a way to cut sessions** (see "Emergency
  termination" below), and a reload that slips through without a drain is not expected to cut one either — which
  is a margin, not the procedure.

The two cases of a planned reload:

- **A standalone reload** (nothing else is being done): the whole of "Before restarting the live service" —
  `withdraw`, the wait, `pause`, drain-complete, the reload, **then remove the pause file and verify that admission
  is back**. A reload does not restart the gateway, and nothing but removing the file lifts the pause.
- **A reload inside a procedure that has already drained** ("Before every Router restart", the witness rollback,
  the zUSDC steps and rollback): the existing `pause` is **kept** — no new `withdraw`, no removal. Before the
  reload, verify that the file still says `pause` and that drain-complete is still reported; reload; and resume
  only at the enclosing procedure's own last step, in its order.

At stage `0` no session can be attached, so the two reloads of this step need no drain.

1. **Log protection first, before the route exists.** The host's global log filter has neither line today (read
   from the host on 2026-12-05). Add both to it, next to the existing `request>headers>Authorization delete`:

   ```
   request>headers>X-Subetha-Session-Request delete
   resp_headers>X-Subetha-Session-Nonce delete
   ```

   `sudo caddy validate --config /etc/caddy/Caddyfile`, `sudo systemctl reload caddy`. **Having no access log is
   not enough**: the live sites have no `log` directive, but Caddy's `http.log.error` entries carry the request's
   headers all the same, and with today's filter the whole session request is written wherever a request is
   logged. Verify before going on:
   - **the file:** `caddy adapt --config /etc/caddy/Caddyfile` (read-only) shows both fields in the filter. This
     checks the file on disk, **not what Caddy is running**;
   - **the running configuration:** read it back from Caddy's admin API on its loopback address
     (`curl -s http://localhost:2019/config/`, on the host; read-only) and find both fields in the logging
     filter there. Only this shows that the reload took. `localhost:2019` is Caddy's default and is **not
     confirmed for the live instance**: first confirm the live instance's admin endpoint (the `admin` global
     option of its Caddyfile; `admin off` means there is no read-back and the check cannot be made this way);
   - **the error log, in a window of its own:** this needs the gateway down, so it is scheduled as a separate,
     short stop of the live service with the owner's go-ahead — **an outage of the public demo and of the witness
     for as long as it lasts** (both are that one service), at a moment with no demo run in progress; at stage `0`
     no session can be attached, so no drain is needed. `sudo systemctl stop proof-of-call-live`; send one request
     to a witness gateway route that already exists (`GET /v1/witness`) carrying a marker value in
     `X-Subetha-Session-Request`, `X-Router-Owner-Key`, `X-Router-Principal` and `Authorization`; it answers `502`;
     `sudo systemctl start proof-of-call-live` and check it as after any start. The `http.log.error` entry the
     request left must hold none of the four markers and no line naming `X-Subetha-Session-Request`. Search
     Caddy's log for the exact marker strings, not by eye;
   - **the access log:** if any site has a `log` directive (none has today), the same search after an ordinary
     request; the nonce line can be seen at work only once a `101` exists, so that part is checked again in step 3a.
2. **Then the route.** Add the `@gateway_session` block of `live/deploy/witness.Caddyfile` to the witness site,
   as it is in the file — with `stream_close_delay 200s` from this first installation on, so that no stream is
   ever opened under a configuration without it. Nothing else in the Caddyfile changes; in particular no
   `stream_timeout` is added. `sudo caddy validate --config /etc/caddy/Caddyfile` (the warning "Unnecessary
   header_up X-Forwarded-For", once per gateway route, is expected), then `sudo systemctl reload caddy`.
3. Check from outside the host (read-only, stage still `0`):
   - routed to the gateway: `GET https://witness.subethalabs.com/v1/verifier-sessions/x` without credentials is
     answered by the gateway with one of its own fixed JSON errors, not by Caddy's bare 404;
   - not routed (404 from Caddy): `POST` and `DELETE` on that path; `/v1/verifier-sessions`,
     `/v1/verifier-sessions/`, `/v1/verifier-sessions/x/y`, `/v1/verifier-sessions/.x`, and with
     `curl --path-as-is`: `/V1/verifier-sessions/x`, `/v1/./verifier-sessions/x`, `//v1/verifier-sessions/x`,
     `/v1/verifier-sessions/x?y=1`, `/v1/verifier-sessions%2Fx`;
   - an attach attempt (the headers `Connection: Upgrade` and `Upgrade: subetha-verifier-stream/1`) is refused by
     the gateway and connects nothing while the stage is `0`;
   - a request with a declared body over 1 KiB on that path is refused by Caddy (an empty `413`);
   - Caddy's log holds no `X-Subetha-Session-Request`, no `X-Subetha-Session-Nonce`, no `X-Router-Owner-Key`, no
     `Authorization` and no request URI — error entries included;
   - every check of step 7 of the witness rollout still passes (the other routes are untouched).
4. These checks say that the route is the intended one. They say nothing about the stream on this instance: that is
   step 3a.

**What a client sees through Caddy that differs from the gateway reached directly** (B3 check 3 and observations
F-2 to F-6, isolated instance; no code change follows from any of them):

- **Unrouted requests** — another method, another case, a bad id, a trailing segment, **a query string** — get
  Caddy's `404` with an empty body, never the gateway's JSON. **A body over 1 KiB** gets an empty `413`. To the
  requester both are *unknown*: it reads the session's state and never takes them for an authoritative
  `session_not_found`. (An empty `413` does not prove the request stayed away from the gateway: with a chunked body
  the request head reached it all the same; the gateway refuses any body by itself.)
- **`426 upgrade_required`** arrives with its status and body unchanged, but without the gateway's `Upgrade`
  response header.
- **The `101` head is not byte-identical**: the three protocol headers once each, plus `Alt-Svc`, `Server` and
  `Date`, in another order and with canonical header-name case. The requester's own check of the `101` accepted
  it.
- **Bytes sent together with the upgrade request are not refused behind Caddy.** Directly the gateway answers
  `400`; through Caddy it never sees them early, and they are delivered as the first stream bytes after the `101`.
  The requester sends none.
- **A client that only half-closes (FIN) before the `101`** gets `HTTP/1.1 499` from Caddy, which then closes;
  without Caddy such a client gets nothing.
- Other answers of the gateway come through with status and body unchanged, with `Alt-Svc`, `Via` and `Date`
  added.

### 3. Restricted acceptance — owner go-ahead required

1. **The allow-list and its privacy.** `WITNESS_REQUESTER_EXECUTOR_PAYERS` is one list of payer addresses for the
   restricted mode and for restricted profiles, and it is **published**: `GET /v1/witness` shows it as
   `restricted.payers` whenever either restriction applies, so that a toolkit can refuse before anything is bought.
   Publishing it shows who takes part in acceptance and links those addresses to their on-chain history before any
   purchase. Therefore:
   - only **dedicated test payer addresses created for acceptance** go on it — never a participant's ordinary
     address, never an address that holds anything but test funds;
   - each participant is **told before being listed** that the address will be public in `GET /v1/witness`;
   - being listed grants nothing by itself: a session still needs ownership of the purchase and the recorded
     payer's signature;
   - a payer taken off the list buys nothing more through the toolkit and gets no new session, and still reads the
     state of its earlier sessions and executions.
2. **3a. Commissioning (the operator alone).** Set `WITNESS_REQUESTER_EXECUTOR=restricted` with **two addresses on
   the list and no more: two dedicated test payers that the operator alone controls** (two, because one check
   below needs two streams at a time and a payer has one session at a time), and restart the service (no demo run in
   progress; nothing can be attached yet). Nobody else can get a session in this state, and the stage is not yet
   "acceptance": nothing is announced, no participant is listed, no run is counted. Do item 3's check, then, with
   those payers and the owner's go-ahead for each paid call (test USDC), run the **F1 checklist on the real
   instance** — the host's own Caddy, the public path, port 443 — because B3 ran on an isolated instance on
   loopback with a gateway built by the test harness:
   - **B3's stream checks again:** the non-WebSocket Upgrade passes and the first bytes arrive at once; a stream
     with idle gaps (each under the gateway's 30 s idle limit) runs past the 10 s read timeouts, past 30 s in all,
     and up to the 180 s lifetime, ended by the front (`deadline` in its record);
   - **B3's section A again — a client that leaves before the `101`**, by FIN and by reset. Expected, as observed
     there: while authentication is pending the front sees it (there: within 0–2 ms), **nothing is claimed, the
     Verifier sees no accept, the state read answers `404 session_not_found`, and the same payer can still
     attach**; a client that leaves during the dial window has its purchase's single session consumed (record
     `closed` / `peer_closed`, zero bytes, capacity released, a later attach `409 session_exists`) — the same
     without Caddy, the gateway's own rule. Record claims, accepts, bytes, the terminal state and the capacity for
     each case; **if the first expectation fails on the real instance, stop: paid rollout does not start**;
   - **a configuration-changing reload with a stream attached** (not only a forced reload of an unchanged file):
     the stream must run on to its own end;
   - **the pinned real binary's full session** through the public path (B3 did not run it);
   - **`witness/src/main.ts` behind Caddy:** the per-address limits count the client's real address whatever
     `X-Forwarded-For` it sends (B3 saw Caddy replace the client's value, but the gateway there took its address
     from the harness);
   - **more than one stream at a time** (the two commissioning payers, from different client addresses: the
     gateway allows one session per payer and one per address; B3 had at most two, and never through the real
     instance);
   - **the log again**, now with a real `101`: no session request and no nonce in Caddy's log;
   - **"Before restarting the live service" once, with a session attached** (`withdraw` takes the mode out of the
     description while a session of a purchase already made is still admitted; `pause` answers a new attach
     `503 mode_off`; the attached session finishes; `"drainComplete": true` is reported only after it; the file
     survives the restart and `"pause"` is `"none"` again once it is removed).
   **All of them must pass before any other payer is listed and before the paid run of item 4 is counted.** If one
   fails, go back to `0` (the rollback below) and stop: what follows is new work (a fix, or another wire format),
   not a setting.
   **3b. Acceptance readiness.** Only then add the other dedicated acceptance payers (through "Before restarting the
   live service").
3. Check (read-only): the drain read says `"stage":"restricted"`, `"pause":"none"`; `GET /v1/witness` names the
   mode under `modesRestricted` and not under `modes`, `restricted.modes` equals it, and `restricted.payers` is
   exactly the list; the published `verifierSessions` limits are there. (`modesRestricted` and `restricted` are
   present exactly when the mode or at least one profile is restricted, and absent otherwise.) A list the gateway
   does not accept never gets this far: the service does not start (see the section's head).
4. The acceptance runs (task F1; each spends test USDC and is the owner's go-ahead), after 3a passed: one hire
   from a user machine through the public origin with the toolkit set up with
   `--mode requester-executor --acceptance` (A-2: the call verified, the audit clean, both payment legs visible,
   **a session record and no execution** for that purchase on the host); the named refusals (a wrong payer signature
   and a wrong owner key connect nothing); and the rollback once, below (A-9). The results go into
   `evidence/requester-executor-f1-a2.md`, with no header, owner key or token in it.

### 4. General availability — owner go-ahead required

Set `WITNESS_REQUESTER_EXECUTOR=1` and restart through "Before restarting the live service" (no demo run). `WITNESS_REQUESTER_EXECUTOR_PAYERS`
stays set while any profile is restricted (it is then still published); otherwise unset it. Check: the mode is in
`modes`; a toolkit set up without `--acceptance` selects it. The toolkit release that makes the mode the default,
and its npm publication, are separate owner actions.

### What to watch

The drain read reports gateway admission-refusal counters and session ends recorded through the running gateway,
with the admissions in progress and the sessions active now — counts and fixed codes only, no payload, header, id
or address; the counters start again at every restart. Front-level rejections and restart-recovered interruptions
are excluded. Check recovery logs (`sessionsInterrupted` and `session_end`) for interruptions. Completed attached
sessions have byte counts in their owner-readable records; active, pre-attachment and interrupted records do not.
No byte aggregate is exposed. Look at once at any `verifier_unreachable` or `interrupted` end. On the
requester's side the mode needs about 2 GiB of free memory and is not recommended on links of about 1 Mbit/s or
below; that is stated by the toolkit's setup, not configured here.

### Rollback (each step: owner go-ahead required; nothing is restored, nothing is deleted)

1. **Pause, drain, then the switch — normally nothing else.** Follow "Before restarting the live service" up to
   drain-complete; then set `WITNESS_REQUESTER_EXECUTOR=0` and restart at a moment with no demo run in progress.
   From `withdraw` on the description does not offer the mode; from `pause` on a new attach is refused (by the
   file, and after the restart at `0` with `503 mode_off`); the state read (`GET /v1/verifier-sessions/{paymentId}` without the
   Upgrade) and every execution route keep answering throughout, so toolkit users keep recovering, verifying and
   auditing what they bought. In an emergency, writing `pause` at once (without the `withdraw` wait) already ends new
   sessions, at the price of the purchases then waiting for a session; the restart can wait for drain-complete. After the restart at `0` the pause file may be removed (the stage keeps the mode off) or
   kept; record which.
   **This is the rollback O-2 and A-9 ask for only with the pause file and the status port configured.** Without
   them the only switch is the restart itself, which cuts attached sessions: that is a disruptive stop, not a
   demonstration of the rollback requirement, and is recorded as such. Not yet run on the host (step 3a is its
   first run there).
2. **Keep the Caddy route.** It serves the state read. Removing the `@gateway_session` block gives up the state
   read (new attaches and reads get Caddy's empty `404`), so calls that were paid and not yet read end not verified
   on the requester's side — and it **does not end sessions that are attached** (B3 section B). It is a way to
   close the route to new requests when the route itself is being abused, not a way to cut a session; for that see
   "Emergency termination".
3. **No journal is restored and no session record is removed.** A purchase that had a session keeps its claim:
   after a restart, and after the mode is enabled again, a second attach or an execution for that purchase is
   refused (`409`). By the design, session records are kept at least 90 days after a session ends and are never
   removed while one is open; no maximum is promised. Session, execution and grant records are kept: the witness
   deletes none of them (only temporary files are removed, and a bundle after 7 days), and its description says so
   (`retention.recordMinDays: 90`, `retention.recordsEvicted: false`; `recordDays: 90` stays for older readers and
   means the same minimum). What the data directory holds: execution records (ids, digests, states, times), their
   bundles until evicted, session records (a grantee attach's also holds the grantee's address), and grant records,
   which hold the **payer's and the grantee's addresses**. `/var/lib/proof-of-call-witness` is archived, never deleted as a fix.
4. Going back from `1` to `restricted` is the same procedure with the list set (and the pause file removed at its
   end). The witness rollout's own rollback (`WITNESS_ENABLED=0` and its later steps) is separate;
   `WITNESS_ENABLED=0` alone does not switch this mode off, and each of its restarts and reloads follows the rule
   stated at its head.

### Emergency termination (owner go-ahead; not part of any planned procedure)

Almost never needed: after `pause` no new attach is admitted, and every attached session ends by itself within the
front's 180 s lifetime. Use what follows only when an attached stream must end **now** (for instance a compromise
is suspected and 180 s is too long). Write `pause` first in every case: new attaches are then refused, **but an
attach whose complete header block was accepted before the file changed still finishes its authentication and its
dial and may attach** — the drain read's `admissionsInProgress` shows whether any is left.

A session that is cut is the purchase's one session: **the call was paid, ends not verified, and nothing is
refunded**; a later attach for that purchase answers `409 session_exists`.

- **A reload is not a cutoff.** With `stream_close_delay 200s` in place, none of the reloads B3 ran — forced,
  changing the delay, removing the route — ended a stream.
- **Stopping Caddy is the only verified immediate cutoff** (`sudo systemctl stop caddy`): it cuts every attached
  stream at once, whatever the delay (B3: the client saw the end 4 ms after the signal, on the isolated instance;
  a stop of the live instance was not run). Each session is recorded `closed` / `peer_closed` with the bytes
  forwarded so far and its capacity is returned. **It takes the whole public surface down** — the witness origin
  and the demo site are the same Caddy process — including the state read and every execution route, until Caddy
  is started again. Justified when a stream has to end at once, or the proxy and everything behind it has to be
  off the network.
- **Restarting the live service is not an immediate cutoff, and its effect on an attached session is not fixed.**
  On an ordinary stop the service refuses new work and then waits for what is in progress — a demo run past its
  paid step, an open agent task, a hire, admitted witness executions — and exits when those are done
  (`live/src/main.ts`, the `stop` function; the unit allows it up to `TimeoutStopSec`, 830 s in
  `live/deploy/proof-of-call-live.service`). It neither closes session streams nor waits for them. So:
  - with nothing else in progress the process exits at once and an attached session is cut then; it is found at
    the next start and recorded `failed` with the reason `interrupted`, never dialed again, its claim kept;
  - with other work in progress the process stays up for as long as that work takes, and a session attached
    meanwhile runs on. If the session reaches its normal end or the front's 180 s lifetime first, it ends
    normally; if the other work finishes first, the process exits then and the session is cut exactly as in
    the first case. Other work in progress does not guarantee that a session finishes.
  Which of the two happens depends on work the operator does not control at that moment. A restart is therefore
  used neither to cut a session now nor to let one finish: for the first, stop Caddy; for the second, the drain
  of "Before restarting the live service".

Afterwards: record which sessions were cut (after a Caddy stop, the drain read's `ended` counts; after a restart
of the live service, the recovery log's `sessionsInterrupted`), and remove the pause file only on the owner's word.

## Worker-executor rollout (execution grants; the hired worker runs the call) — owner go-ahead required for each host step

In worker-executor mode (specs/worker-executor-design.md) the **hired worker** runs the zkTLS session and the proof
of a paid call on its own host. The requester registers a signed execution grant at the witness
(`POST /v1/verifier-grants`), hands the worker the single-use payment header and the order, and the worker attaches
to the purchase's Verifier through the witness with its own key (`GET /v1/verifier-grants/{paymentId}/session`, an
HTTP/1.1 Upgrade). The witness host carries the stream, as for requester-executor sessions, and runs no executor and
no proof for such a call. **No new public port, no firewall or security-group change, no new DNS record** on the
witness host. The worker's host gains a size-capped filesystem, a dedicated directory, a pause file and an
operator procedure.

**Status: none of this section has been run on any host.** Built and tested on the development machine (macOS)
only: the protocol module (task WP1: paths, header names, limits, bounds, thresholds, texts), the worker's
execution store and run-root check (WK1), the witness's registration store and limit counters (WS0), the grant
routes, grantee admission and the grant view in the gateway (WS1), the witness's stage switch, restriction, the
pause file and drain counts for this mode and the published limits (WS2), the worker's settings, tools, pause
file, drain line and health answer (WK2), and the worker's real runner, crash recovery and the `executor-resolve`
command (WK3). The passages below describe that code as built; the code (the headers of `witness/src/main.ts` and
`agents/worker-service/src/main.ts`) is the reference, and a deployed later commit is compared with it again.
**Still not done:** the toolkit's widened description reader (task WT1; see the deployment order below), the
requester's planning, verification and hire flow (WR2, WR3), the integration runs on doubles and with the local
real binary (WE1, WE2), and the experiments WX-2b, WX-3 and WX-4. Nothing of this code has run on Linux, under
systemd, on a tmpfs or behind Caddy. **The grant routes have never been run through Caddy** (the Caddy file's
header says what is assumed), and **no worker host has a capped run root yet**.

**Deployment order (binding; tasks "From WS2").** The toolkit released today reads an advertised
`"worker-executor"` in `modes` or `restricted.modes` of `GET /v1/witness` as malformed (`modes_malformed` /
`restricted_malformed` in `parseModeAdvertisement`, `packages/toolkit/src/witness-client.ts`), and a malformed
advertisement makes the requester-executor mode unavailable to that toolkit. So **the toolkit with the widened
reader (task WT1) is released, and its clients updated, BEFORE any non-zero `WITNESS_WORKER_EXECUTOR` stage
(`restricted` or `1`) is deployed** on the witness. Stage `0` publishes no such entry and may be deployed before.
The witness keeps advertising truthfully; the order is kept by not raising the stage early.

Files (no secrets; placeholders in `<...>`):

| File | What changes |
|---|---|
| `live/deploy/witness.Caddyfile` | one more line in the global log filter (`request>headers>X-Subetha-Grant-Session-Request delete`), installed and verified first; then the three `@grant_*` blocks in the witness site (the attach with `stream_close_delay 200s`). The `@worker` route is unchanged: Caddy sets no response limit, so the 512 KiB answers of `execute_call` / `execution_state` pass (not verified through Caddy) |
| `live/deploy/proof-of-call-live.witness.env.example` | `WITNESS_WORKER_EXECUTOR=0`; nothing else is new (the allow-list, the pause file and the drain read are the requester-executor mode's) |
| `live/deploy/proof-of-call-worker.env.example`, `…-worker-01.env.example` | `WORKER_EXECUTOR=0` and, commented, `WORKER_EXECUTOR_PAUSE_FILE`, `WORKER_WITNESS_ORIGINS`, `SUBETHA_ZKTLS_DELIVERY_BIN`, `SUBETHA_ZKTLS_SRS_DAT`, `WORKER_DELIVERY_SHA256`, `WORKER_RUN_DIR`, `WORKER_EXECUTION_DIR`; `WORKER_EXECUTOR_STORAGE` stays unset |
| `live/deploy/proof-of-call-worker.service`, `…-worker-01.service` | the required form of the run root (a 32 MiB tmpfs mounted by the host, in the header comment) and commented unit lines (`RequiresMountsFor=`, `ReadWritePaths=`), and the note that the resource limits come from WX-3 |

### The gates

"Recorded" means an evidence file with a **PASS** for a network condition that is still the supported one (tasks
document section 8, the enabling rule). Today **WX-1 and WX-2a are recorded** (condition C: round trip at most
300 ms and at least 1 Mbit/s per direction on requester–witness, requester–worker and worker–witness);
**WX-2b, WX-3 and WX-4 have not been run**. The rollout is limited to condition C; a worker whose link to the
witness is slower makes paid calls that end not verified, and the requester cannot see that link before paying.

| Stage | Witness `WITNESS_WORKER_EXECUTOR` | Worker `WORKER_EXECUTOR` | Entered only after |
|---|---|---|---|
| Deployed, off | `0` | `0` | WS1, WS2, WK2, WK3 integrated and the build deployed (owner go-ahead, WOA-1 / WOA-2) |
| Restricted acceptance | `restricted` | `1` on an approved worker host only | **the toolkit with WT1's widened reader released and its clients updated** (the deployment order above); **the gate WL**: WX-1, WX-2a and **WX-2b** recorded, the local tests green with WET-16 passed (not skipped), the final review approved; **WX-3 recorded for that worker host** (WO-3: a host does not offer the mode before); steps W2 and W3 below; the owner's go-ahead (WOA-1, WOA-2) |
| Public | `1` | `1` | the paid run WA-8 recorded (task WF3); **the body-privacy state "demonstrated"** (WX-4, set by task WB); the RE task F2 integrated; the owner's go-ahead (WOA-1) and the toolkit release, whose publication is the owner's (WOA-5) |

A stage is never skipped. If the paid run is deferred, the mode ships switched off and the only description is
"built and locally tested; not enabled".

### What may be said about a run (WD-5, WM-7; design 11)

- The body-privacy state is a constant of the release, `BODY_PRIVACY_STATE` in
  `packages/protocol/src/execution-grant.ts`, committed as **`inconclusive`**. In that state no text says that
  SubEtha's Verifier or front cannot obtain the response body, for this mode or for the requester-executor mode, and
  the public stage stays closed. It changes only through task WB with WX-4's recorded evidence.
- A run whose worker SubEtha operates (the demonstration worker on the demo host) carries, wherever it is shown or
  cited, the label of `runLabel` (WD-5): "SubEtha operated the worker in this run and therefore saw the response as
  the worker; the run shows the mechanism, not that SubEtha did not see the response." — with the further sentence
  about the execution protocol only in the demonstrated state. A run with a worker operated by someone else is
  labelled with that operator (WF5). "SubEtha did not see the response body" is said of a run only when both hold:
  another operator, and the demonstrated state.
- Evidence files hold no header value, owner key, token, grant or grantee signature, order or response.

### The worker host (WOA-2)

- **Another host than the requester's machine**, with the `delivery` binary and the SRS installed, the capped run
  root of step K1, and the memory WX-3 shows it needs (`executor-prove` reported about 1.07 GiB for its proving key
  in WX-1 on the development machine; that is not a figure for any host).
- **Not the demo host.** Requirement WO-1 says the witness host runs no executor and no proof for a call in this
  mode, and the demo host is the witness host (it also runs the demonstration worker, `proof-of-call-worker`, which
  stays at `WORKER_EXECUTOR=0`). Coordinator decision (2026-12-05): the steps K1–K5 below are **not** applied to the
  demo host. Putting an executor next to the witness would need a revision of the requirements by the owner, not a
  deployment approval. (Design 15's WX-3 text mentions the demo host; that mention does not authorize it.)
- The worker reaches the witness origin over the public network (TLS, port 443, no redirect followed). Its own
  reverse proxy, if it is not behind the witness's Caddy, must admit request bodies of 256 KiB and answers of
  512 KiB on its MCP path (no template for it here).

### W1. Witness: deploy with the mode off — owner go-ahead required

1. Read-only first, as step 1 of the requester-executor rollout (the units, the deployed commit, `caddy version`).
2. Back up `/etc/proof-of-call-live.env` and `/etc/caddy/Caddyfile` with a UTC timestamp suffix.
3. Deploy the commit as step 4 of the witness rollout, **through "Before restarting the live service"** if
   requester-executor sessions can exist at that moment (a restart cuts them: paid, not verified). Append
   `WITNESS_WORKER_EXECUTOR=0`.
4. **The data directory.** `WITNESS_DATA_DIR` (`/var/lib/proof-of-call-witness`) must exist before the service
   starts: the registration store (WS0, committed) never creates it, refuses to start without it, creates only
   `grants/` inside it, and syncs both directories at every start (it refuses to start if it cannot). The directory
   was provisioned in the witness rollout; check it is there and in the unit's `ReadWritePaths=`. After the start,
   `grants/` exists inside it. It is kept like the other stores: archived, never deleted as a fix. Each record in
   `grants/` holds the purchase's payer address and the grantee's address (with ids, digests and times); the witness
   never deletes these records (`retention.recordsEvicted: false` in `GET /v1/witness`).
5. Check (read-only): the journal shows no configuration refusal. `WITNESS_WORKER_EXECUTOR` is refused like
   `WITNESS_REQUESTER_EXECUTOR` — **the whole live service stops**, the public demo included: a value other than
   `0`, `restricted`, `1` (unset or empty is `0`) logs `live: witness: WITNESS_WORKER_EXECUTOR must be 0,
   restricted or 1`, and `1` while the release's body-privacy state is not "demonstrated" (today it is
   `inconclusive`) logs `live: witness: WITNESS_WORKER_EXECUTOR must be 0 or restricted while the body-privacy
   state is not demonstrated`; the process exits with status 2 and systemd restarts it into the same refusal. Keep
   the backup of the environment file at hand.
   **The start log at stage `0`.** The stage being `0` is not logged by a line of its own; the mode is simply not
   offered. The line to look for is **`{"witness":"grant_mode_off","reason":…}`**: the gateway writes it at start,
   whatever the stage, when the registration store cannot be used — reason `grant_store_unavailable` (the store
   could not be opened: `grants/` in `WITNESS_DATA_DIR` could not be created, used or synced) or
   `grant_recovery_failed` (at start the store's temporary files could not be removed, the store could not be
   listed, or the limits could not take what is on disk;
   a `{"witness":"grant_recovery_failed"}` line comes first). With either, **the witness starts all the same**,
   payer sessions and witness executions are unaffected, the mode is not offered by `GET /v1/witness`, and **new
   admissions of this mode are disabled for this process at every stage**: a new registration and a grantee attach
   are refused `503 mode_off` once they reach the mode check. Earlier refusals keep their precedence (the request's
   own validation, authentication, rate limits, purchase ownership and state), so not every grant request is
   answered `mode_off`. The two reasons differ in what is still served:
   - `grant_store_unavailable` — there is no store in this process: a registration that passes the earlier checks
     is refused `mode_off` before any record is read (no identical retrieval), and the owner's view answers
     `500 internal` after its ownership check.
   - `grant_recovery_failed` — the store is open but its records were not counted back: the owner's view still reads
     it (`200` with the view, or `404 grant_not_found`), and an identical registration on record is still retrieved
     (`200`) before the mode check; only new registrations and grantee attaches are refused.

   Nothing is repaired by deleting `grants/`; a restart is a new attempt. A file under
   `grants/` that cannot be read logs `{"witness":"grant_records_unreadable","count":n}` and keeps its purchase's
   grant paths closed. The gateway's `started` line (and the live service's `live: witness gateway started
   (recovered: …)`) carries `grantTemps`, `grantsOpen`, `grantsKept` and `grantsUnreadable`.
   `GET /v1/witness`
   through the public origin has `verifierGrants` (the published limits) and `disclosures.workerExecutor`, and does
   not name `worker-executor` under `modes` or `modesRestricted`; the drain read answers as before.

### W2. Witness: log protection, then the grant routes — owner go-ahead required (public exposure)

1. **Log protection first, before any `@grant_*` block exists.** Add to the host's global log filter, next to the
   existing `request>headers>Authorization delete`:

   ```
   request>headers>X-Subetha-Grant-Session-Request delete
   ```

   (and the two session lines of the requester-executor rollout's step 2, if they are not there yet). The header
   carries the worker's signed session request for one purchase; without the line it is written wherever a
   request is logged, `http.log.error` entries included. Verify exactly as in the requester-executor rollout's
   step 2.1 — the file (`caddy adapt`), the running configuration (the admin endpoint, once confirmed), and the
   error log with a marker value in `X-Subetha-Grant-Session-Request` as well as in the four headers named there.
   **The error-log check stops the live service: an outage of the public demo and the witness for its duration**,
   and, if requester-executor sessions can exist, it is done only after that rollout's drain (a stop cuts them:
   paid, not verified). This line has not been checked on any Caddy yet.
2. **Then the routes.** Add the three `@grant_*` blocks of `live/deploy/witness.Caddyfile`, as they are in the file
   (`stream_close_delay 200s` from the first installation; no `stream_timeout`). Nothing else changes.
   `sudo caddy validate --config /etc/caddy/Caddyfile`, then the reload — following the requester-executor rollout's
   policy for reloads ("2. The Caddy route") whenever its sessions can exist.
3. Check from outside the host (read-only; the stage still `0`). What Caddy answers itself (`404`, `413`) is Caddy's
   behaviour; every answer named as the gateway's below is the built gateway's (WS1 for the routes and their
   refusals, by the precedence of `classifyGrantRequest` in `packages/protocol/src/execution-grant.ts`; WS2 for the
   stage), shown on the development machine only:
   - routed to the gateway (its own JSON error, not Caddy's empty `404`): `POST /v1/verifier-grants` with
     `Content-Type: application/json`, a body of a few bytes and no credentials (`401 unauthorized`; without that
     content type or with an empty body the gateway answers `400 grant_invalid` first);
     `GET /v1/verifier-grants/x` without credentials (`401`);
     `GET /v1/verifier-grants/x/session` without the Upgrade (`426 upgrade_required`; Caddy may drop the
     `Upgrade` response header, as B3 saw on the session route);
   - not routed (Caddy's `404`): `PUT`/`DELETE` on those paths, `GET /v1/verifier-grants`, `POST
     /v1/verifier-grants/x`, `/v1/verifier-grants/`, `/v1/verifier-grants/x/y`, `/v1/verifier-grants/.x`,
     `/v1/verifier-grants/x/session/y`, and with `curl --path-as-is`: `/V1/verifier-grants`,
     `/v1/./verifier-grants`, `//v1/verifier-grants`, `/v1/verifier-grants?x=1`, `/v1/verifier-grants%2Fx`;
   - a declared body over 4 KiB on the registration, over 1 KiB on the two `GET` paths: Caddy's `413`;
   - an attach (`Connection: Upgrade`, `Upgrade: subetha-verifier-grant-stream/1`) connects nothing at stage `0`;
   - Caddy's log holds no `X-Subetha-Grant-Session-Request`, no `X-Subetha-Session-Nonce`, no
     `X-Router-Owner-Key`, no `Authorization` and no request URI;
   - every check of the witness rollout's step 7 and of the requester-executor rollout's step 2 still passes.
4. These checks say the routes are the intended ones. **What only a real stream shows** — that the grant token
   passes Caddy, that a registration arrives with its `Content-Length` and without `Transfer-Encoding`, the 180 s
   lifetime across reloads, a 512 KiB worker answer — is shown first locally (task WE2, a local Caddy with these
   blocks) and then on the host in W3. If any of it fails, stop: that is new work, not a setting.

### W3. Witness: restricted acceptance (task WF1) — owner go-ahead required

Only after the deployment order is met (WT1's toolkit released and clients updated), the gate WL and WX-3 for the
worker host (above).

1. **The allow-list** is `WITNESS_REQUESTER_EXECUTOR_PAYERS`, the ONE list for every restricted mode and every
   restricted profile, published in `GET /v1/witness`: the rules of the requester-executor rollout's step 3.1
   apply unchanged (dedicated test payers only, each told before being listed). A payer listed there is admitted by
   **every** mode at stage `restricted`.
2. Set `WITNESS_WORKER_EXECUTOR=restricted` with the acceptance payer on the list; restart through "Before
   restarting the live service".
3. Show on the host and record in `evidence/worker-executor-wf1-witness.md` (no header, key, token or signature):
   `GET /v1/witness` names `worker-executor` under `modesRestricted` (not `modes`) with `restricted.payers` exactly
   the list; a registration for a purchase of an unlisted payer answers `503 mode_off`; a grant presented by
   another key and an expired grant connect nothing (no `101`, no session record for the purchase). Each purchase
   made for these checks spends test USDC and is the owner's go-ahead.
4. The stream checks on the real instance, as the requester-executor rollout's step 3a lists them for its route,
   now for `subetha-verifier-grant-stream/1`: the Upgrade passes, a stream runs to the front's 180 s lifetime, a
   configuration-changing reload leaves an attached stream running, the log holds no grantee session request and no
   nonce after a real `101`. All must pass before the paid run (WF3) is counted.

### W4. Witness: public — owner go-ahead required

Only with WF3 recorded **and** the state "demonstrated" (task WB). `WITNESS_WORKER_EXECUTOR=1`, through "Before
restarting the live service"; `GET /v1/witness` then names `worker-executor` under `modes`. A build whose
body-privacy state is not "demonstrated" refuses to start with `1` (W1 step 5): the whole live service stops. The toolkit release that proposes the mode, and its publication, are the owner's.

### Planned maintenance on the witness: one pause file for both modes

`WITNESS_SESSION_PAUSE_FILE` governs this mode with the same two steps as
the requester-executor mode, and it is **one file for both**: whatever it says applies to both modes at once.
`withdraw` takes this mode out of the description too, while registrations and grantee attaches of purchases
already made are still admitted; `pause` refuses new registrations and new grantee attaches (`503 mode_off`) as
well as new payer attaches; the owner's grant view read, a registration's identical retrieval and streams already
admitted continue. The drain read counts grantee admissions and grantee sessions with the payer ones; its `stage`
is the requester-executor stage, not this mode's (see "The drain read" in the requester-executor rollout), and only
its `"drainComplete": true` establishes the drain of both modes.

The order of "Before restarting the live service" is kept, with one change to its step 2: **wait for the later of
the two** — that section's rule (the session deadlines of the purchases made before `withdraw` was confirmed), and,
for this mode, **180 s (the session deadline) from that confirmation**, so that every grant already registered has
attached or lapsed (design 5.5). Then `pause`, then `"drainComplete": true`, then the restart or reload, then the
file removed and admission verified. A requester whose purchase was made and whose worker attaches after `pause`
has paid for a call that ends not verified; nothing is refunded. A restart without this order cuts attached grantee
streams the same way.

### K1. Worker host: the capped run root — owner go-ahead required (mounting a filesystem on a host)

The run root is where the executor's processes write: the order file (it holds the single-use payment header), the
session's output, the response plaintext (`executor/private/secret.json`) until cleanup, and the proof. Its size is
the bound, so it must be a filesystem of its own (design 7.1).

1. `id -u pocworker`, `id -g pocworker` (read-only).
2. **Look at the path first (read-only):** `sudo ls -la /run/proof-of-call-worker-run` and `findmnt
   /run/proof-of-call-worker-run`. It must be **absent, or an empty directory that is not a mount**. If it is a
   directory with entries, or a mount that is not this tmpfs, **stop**: entries there can be the residue of an
   interrupted call (the order file with the payment header, the response plaintext), and mounting over them hides
   them from the worker's recovery while leaving them on disk. They are handled by "Residue in a run root that is
   not the tmpfs" below, before any mount.
3. Add the `tmpfs` line from the header of `live/deploy/proof-of-call-worker.service` to `/etc/fstab`, with those
   numbers; `sudo systemctl daemon-reload`, which generates a mount unit for the path; start it with
   `sudo systemctl start "$(systemd-escape -p --suffix=mount /run/proof-of-call-worker-run)"` — systemd creates
   the empty mount point if it does not exist, and mounts it again at every boot (`/run` itself is emptied at boot).
4. Check (read-only): `findmnt -no FSTYPE,SIZE,OPTIONS /run/proof-of-call-worker-run` shows `tmpfs`, `32M`, and
   `nosuid,nodev,noexec`; `stat -f -c '%b %s' /run/proof-of-call-worker-run` (blocks and block size, the two
   numbers `checkRunRoot` multiplies) multiplies to at most 33554432;
   `stat -c '%U %a %d' /run/proof-of-call-worker-run` shows `pocworker 700` and a device number different from
   `stat -c %d /run` and from that of the execution directory (K2). These are the conditions `checkRunRoot`
   (`agents/worker-service/src/storage-check.ts`, WK1, committed) evaluates: identity, cap, accessibility, never
   contents. The service (WK2, WK3) calls it at start and again before each reservation, and keeps the executor
   off when it fails ("The storage checks' reasons" below). None of it has been tried on a Linux tmpfs yet.
5. Never larger than 32 MiB, never a directory on the root filesystem, never shared between two workers.

### K2. Worker host: the execution directory

`WORKER_EXECUTION_DIR` (`/var/lib/proof-of-call-worker/executions` in the example) is **dedicated** to the
execution store: records, the worker's own copy of each bundle, quarantine records and the lock. Only the service
writes there. **Committed (WK1, the store itself):** it creates the directory (mode `0700`) when it is constructed;
it refuses any write that would take the directory over its 16 MiB budget (the filesystem must actually have that
much free); requester access to a bundle ends ten minutes after the task's deadline and to a record 24 hours after
it, decided by the clock at each read; one collection pass (`collect()`) deletes only what belongs to executions
whose `cleanup` is `"done"`, and turns an expired record whose cleanup is not done into a quarantine record, which
stays until an operator resolves it. **Built in the service (WK2, WK3):** the service constructs the store when
`WORKER_EXECUTION_DIR` is set, runs the collector's first pass during its startup (after reconciliation) and then
every 60 s, which is what makes physical deletion happen within two minutes of the end of access — for executions
with `cleanup: "done"` only, never for unresolved ones. A failed collector pass keeps the executor off until a
restart (reason `collector_failed`).

**It permanently contains `executor.lock.acquire/` with exactly one entry** — `free`, or `owner.<pid>.…` while a
start is acquiring — and usually `executor.lock`. These are part of the store, counted in its budget, and are never
removed or "cleaned up" by hand; a stopped service's `executor.lock` names a dead process and the next start takes
it over by itself. The directory is archived, never deleted as a fix.

### K3. Worker host: deploy with the executor off — owner go-ahead required

1. **The run root reachable by the service, first.** Enable the two commented run-root lines of
   `live/deploy/proof-of-call-worker.service` — `RequiresMountsFor=` (the unit does not start without the mount)
   and `ReadWritePaths=` for the run root (under `ProtectSystem=strict` the run root is otherwise read-only to the
   service, and its recovery could not remove what an interrupted call left: the order file with the payment
   header, the response plaintext). `sudo systemctl daemon-reload`. **These two lines stay enabled from now on,
   also at `WORKER_EXECUTOR=0`**, for as long as an execution record, a quarantine record or a run-root entry can
   exist on this host (in practice: until the worker is retired from this mode and the rollback's last step is
   done). They are not a capability: they offer nothing to a requester.
2. Deploy the build; append the worker-executor lines of the env example with `WORKER_EXECUTOR=0` and the real
   paths and digest; leave `WORKER_EXECUTOR_STORAGE` unset; restart at a moment with no hire running.
3. With `0` the worker gives no v2 acceptance and answers `executor_off`, and its startup still loads the execution
   store and reconciles the run root (design 7.4, 7.5), so an earlier run's residue is cleaned or quarantined
   whatever the switch says (or, for an entry whose name the store cannot record, left in place under
   `run_root_unexpected_entry`: "Residue in a run root that is not the tmpfs"). Check the startup report (below, "The startup report"): at `0` it is
   `worker executor: not enabled (executor_switched_off)` — any further reason in the parentheses (a storage check's,
   `cleanup_unconfirmed`, `store_unreadable`, …) is to be dealt with before K5 — and no `worker executor: unresolved
   …` line; an ordinary hire works as before.

### K4. Worker host: WX-3 (task WF2) — owner go-ahead required

*(The procedure is design 15's. The supervisor and the startup report exist (WK2, WK3); the measurement command
itself does not, and WX-3 has not been run.)* The worker service stays at `WORKER_EXECUTOR=0` throughout; **the measurement is run
in isolation**, so that its limits are not the unit's present ones and nothing it does is a call:

- **The measurement command itself is not specified yet** (design 15 gives the procedure, not a command; the
  supervisor it runs under is WK3's runner). Until it is, this runbook cannot claim that the measurement leaves the
  worker's production data untouched; the rules below are what that command must satisfy, and they are checked
  against it when it exists;
- as a one-off transient unit, e.g. `sudo systemd-run --unit=poc-wx3 --uid=pocworker --gid=pocworker
  -p MemoryMax=<generous, well above the expected peak> -p TasksMax=<generous> -p ProtectSystem=strict
  -p ReadWritePaths=<the two disposable directories below, and nothing else> --wait <the WX-3 command>`: its write
  exceptions name **exactly** the disposable paths, never `/var/lib/proof-of-call-worker` or the worker's run root;
- on **disposable** storage only: a separate 32 MiB tmpfs mounted the same way (for example
  `/run/proof-of-call-worker-wx3`) as its run root, and a separate, newly created, empty execution directory (for
  example `/var/lib/proof-of-call-worker-wx3-exec`) as its `WORKER_EXECUTION_DIR` — the execution records, the
  quarantine records and the lock files of the measurement live there, never in the worker's own execution directory,
  and no measurement entry ever appears in the worker's run root (it would be an unowned entry there);
- with a **fixture-only configuration**: its own environment, not `/etc/proof-of-call-worker.env`; the WX-1 world on
  this host's loopback only (a local Verifier and the fixture provider, a recorded lab pair). **No witness origin,
  no Router purchase, no paid call, no real payment header, not the worker's identity key.**
- afterwards the disposable tmpfs is unmounted and the disposable execution directory removed (both hold fixture
  data only); the evidence file records that they were.

Measured, with the host's other services running as in production: session, proof, and both under the worker's
supervisor, five times each; peak memory, times, the run root's largest usage, the other services' health; then the
containment, storage and cleanup cases (design 15). The evidence goes to `evidence/worker-executor-wx3-<host>.md`.
**The unit's `MemoryHigh`, `MemoryMax`, `TasksMax` and `CPUQuota` are then set from it and applied before K5**
(edit the unit, then `sudo systemctl daemon-reload`; they take effect at K5's restart); the
executor is never switched on under the present small limits. If WX-3 does not pass, this host does not offer the
mode (WO-3) and stays at `0`.

### K5. Worker host: switching the executor on — owner go-ahead required

In this order:

1. **The witness at `restricted`** (W3), checked in `GET /v1/witness` — which needs the deployment order (WT1's
   toolkit released and clients updated) to have been met first.
2. **On the worker, paused first:** put the pause file in place (`WORKER_EXECUTOR_PAUSE_FILE`; write a complete
   temporary file in the same directory and rename it onto the path); check that the resource limits measured in
   K4 are in the unit (the run-root lines have been enabled since K3); set `WORKER_EXECUTOR=1`;
   `sudo systemctl daemon-reload`; restart at a moment with no hire running.
3. Read the startup report. With the pause file in place and nothing outstanding it is exactly
   `worker executor: ready` followed by `worker executor: not enabled` **with no parentheses** (the executor is
   ready; it is not offered only because of the pause file), no `worker executor: unresolved …` line, and the
   health answer is `{"executor":"paused"}` or `{"executor":"drained"}`. Any reason in parentheses — a storage
   check's, `cleanup_unconfirmed`, `store_unreadable`, … — means the executor stays off by itself; see "The storage
   checks' reasons" and the sections after it. `WORKER_EXECUTOR_STORAGE` must still be unset in
   `/etc/proof-of-call-worker.env` (the report does not name it).
4. **Then remove the pause file.** From now on the worker gives v2 acceptances and reservations. Verify with the
   health answer: `{"executor":"ready"}` (not `paused`, `drained` or `off`). (This paused start, then the check,
   then the removal of the file, is the order the coordinator settled on 2026-12-05; the tasks brief's shorter
   "pause file absent → executor on" ends in the same state.)

### The startup report

With `WORKER_EXECUTION_DIR` set, the service runs the executor's startup (design 7.4: the lock, the storage checks,
reconciliation and containment, temporary files, the collector's first pass, readiness) **before its listener
serves any tool**, and writes these fixed lines to stdout (the journal):

- `worker executor: ready` or `worker executor: not enabled` — the executor's own verdict on readiness, before the
  pause file is considered;
- `worker executor: enabled`, or `worker executor: not enabled (<reason>, …)` — whether the capability is offered
  now. Without parentheses the only thing keeping it off is the pause file. Reasons are fixed words:
  `executor_switched_off` (`WORKER_EXECUTOR=0`), the storage checks' four reasons below, `cleanup_unconfirmed`,
  `cleanup_outstanding`, `state_unfinished`, `run_root_inaccessible`, `run_root_not_empty`,
  `run_root_unexpected_entry`, `bundle_unreadable`, `statement_unavailable`, `runner_contract_violation`, and the
  storage faults `store_unreadable`, `store_inconsistent`, `store_write_failed`, `collector_failed`;
- one line per obligation the startup could not close, each naming the key `executor-resolve` takes:
  `worker executor: unresolved <key> (quarantine, execution|no record owns it, run-root entry "<name>"); resolve it
  with executor-resolve`, or `worker executor: unresolved <taskId>-<seq> (execution, cleanup pending|unconfirmed,
  run-root entry "<token>"); resolve it with executor-resolve`. **Each such line is an instruction to the
  operator**: "Quarantine and `executor-resolve`" below.

While running, the service may also log `worker executor: storage fault (<reason>); the executor is off until a
restart reconciles`, `worker executor: cleanup of a call could not be confirmed; the executor is off until it is
resolved`, and the drain line (below). The health answer (`GET /health`, Host and Origin checked like `/mcp`) is
`{"executor":"off"|"ready"|"paused"|"drained"}` and nothing else: **it never names a reason**; the reasons are in
the journal only.

### The storage checks' reasons

The four reasons are what `checkRunRoot` (WK1) returns. The service (WK2, WK3) calls it at start and again before
each reservation, and keeps the executor off when it fails (no v2 acceptance, `executor_off` for reservations); at
start the reason is named in the startup report's `not enabled (…)` line, and the health answer says only `off`. A
check that fails before a reservation keeps the executor off until the next start evaluates readiness again. None
of the reasons is caused by what is inside the run root; the contents are the reconciliation's business (WK3), which runs
whatever the check answered, as long as the run root can be listed.

**No reason is ever fixed by mounting over a path that has entries.** First diagnose, read-only:
`sudo ls -la <WORKER_RUN_DIR>`, `findmnt <WORKER_RUN_DIR>`, and `stat -c '%d %U %a %F' <WORKER_RUN_DIR>
<WORKER_RUN_DIR>/.. <WORKER_EXECUTION_DIR>` (as root, and once more as the service's user with `sudo -u
pocworker`, to see what the service can stat).

| Reason | Meaning | What the operator does |
|---|---|---|
| `run_root_missing` | `WORKER_RUN_DIR` does not exist, or is not a directory | absent: K1 from step 2 (nothing can be hidden). Something that is not a directory: stop and tell the owner; do not remove it |
| `run_root_inaccessible` | it cannot be examined, listed or written, or its size cannot be read | owner and mode (`pocworker`, `0700`), and the unit's `ReadWritePaths=` line for it (K3 step 1; after editing the unit, `sudo systemctl daemon-reload`, then restart). Never a mount |
| `run_root_same_filesystem`, a device equal | the run root's device equals its parent's (it is a plain directory, not a mount) or the execution directory's | if it is **empty**: K1 from step 2. If it has **entries**: "Residue in a run root that is not the tmpfs" below — not a mount. If the execution directory is on the run root's filesystem: the configuration is wrong; stop and tell the owner |
| `run_root_same_filesystem`, a lookup failed | the execution directory or `<run root>/..` could not be stat'ed by the service, so identity cannot be shown | an access problem of the **execution directory** (its path, owner, the unit's `ReadWritePaths=`) or of the parent; fix that access (a unit edit is followed by `sudo systemctl daemon-reload` before the restart). Never mount anything for it |
| `run_root_not_capped` | its total size is above 32 MiB, or not a positive number | a tmpfs of the wrong size: `sudo mount -o remount,size=32m <WORKER_RUN_DIR>` (a tmpfs remount keeps and shows its entries) and correct `/etc/fstab`. Any other filesystem there: treat its entries as residue (below) before it is unmounted and replaced |

### Residue in a run root that is not the tmpfs

Entries in a plain directory (or in a mount about to be replaced) can
be an interrupted call's: they may hold the payment header and the response plaintext. They are dealt with by the
worker's own recovery and the quarantine procedure **at that path, before** any tmpfs is mounted there:

1. Keep the worker at `WORKER_EXECUTOR=0`, with the pause file in place, and the `ReadWritePaths=` line for the path
   enabled (K3 step 1); do not add the tmpfs line yet (and comment out `RequiresMountsFor=` for this one start, so
   that the unit starts without the mount); after that edit, `sudo systemctl daemon-reload` — without it the loaded
   unit keeps the old dependency. Then restart. The startup's reconciliation lists the directory, checks the
   recorded processes, removes owned residue whose processes are confirmed gone, and quarantines the rest (each
   quarantine is a `worker executor: unresolved <key> …` line of the startup report) — with one fail-closed
   exception (design 7.4, amended 2026-12-06): an entry whose name the store cannot record gets the reason
   `run_root_unexpected_entry`, no quarantine record and no key. It is left in place, nothing deletes it
   automatically, readiness fails, and `executor-resolve` cannot resolve it: stop and tell the owner.
2. Resolve every quarantine as in "Quarantine and `executor-resolve`" (an unowned entry: by the operator's
   statement, without opening its files).
3. Only when `sudo ls -A <WORKER_RUN_DIR>` prints nothing: stop the worker, K1 from step 2, enable
   `RequiresMountsFor=` again in the unit, **`sudo systemctl daemon-reload` again** (K1's own reload came before this
   edit, so it did not load the restored dependency), then start. Do not delete entries by hand at any point.

**Every edit of a unit file in this section** (the run-root lines, the resource limits, a `ReadWritePaths=` fix) is
followed by `sudo systemctl daemon-reload` before the unit is started or restarted; otherwise systemd keeps running
the previous definition.

### Execution store refusals at start

The store (WK1) refuses rather than guess. Its error codes are `locked`, `unreadable`, `inconsistent`,
`storage` and `publish_uncertain`. How the service shows them (WK2, WK3): a refusal while the store is opened or its
lock taken stops the start — `worker service failed to start: execution_store_<code>` on stderr, exit status 1 (a
`locked` store is first tried six times in total — five retries, after waits of 250, 500, 1,000, 2,000 and
4,000 ms); anything the startup or a running call then finds
wrong in the store does not stop the service but keeps the executor off, named in the startup report or in a
`storage fault (…)` line as `store_unreadable`, `store_inconsistent` or `store_write_failed`. None of them is
ever treated as "nothing there", and none is repaired by deleting files.

- **`locked`**: another instance holds the store, or is acquiring it right now. First make sure no other process
  uses the directory (`systemctl status proof-of-call-worker`, and no hand-started copy). If none does, look
  (read-only): `sudo ls -la <WORKER_EXECUTION_DIR>/executor.lock.acquire`.
  - One entry, `free` or `owner.<pid>.…` of a process that no longer exists: the store takes it over by itself; a
    persisting `locked` then means the pid is alive (see the last point).
  - **EMPTY — the one operator repair.** This arises only if the very first start on this directory died between
    two adjacent steps, or power was lost before that start had synced the directory. Every start then answers
    `locked`. With **every starter stopped** (the unit stopped, nothing else that could start the worker on this
    directory), create the missing entry as the service's user, and start again:
    `sudo -u pocworker mkdir -m 0700 <WORKER_EXECUTION_DIR>/executor.lock.acquire/free`. Never remove the
    directory, and never make `free` while anything could be starting.
  - More than one entry, or a name that is not one of those two forms: not the store's doing. Change nothing; stop
    and tell the owner.
  - The lock or the entry names a process id that a live, unrelated process now uses, or the lock was written under
    another host name (the host was renamed): the store refuses, and **no repair is specified** in the design or the
    tasks. Change nothing; stop and tell the owner.
- **`unreadable`, `inconsistent`, `storage`, `publish_uncertain`**: the executor stays off. Archive the directory
  (copy, never move), change nothing in it, and tell the owner.

### Quarantine and `executor-resolve`

Two things keep the executor off until an operator resolves them, at every restart, however many: a run-root
entry that no record names (an **unowned** quarantine), and a call whose
processes could not be confirmed gone (`cleanup: "unconfirmed"`, which becomes a quarantine record when its access
ends). Retained results are still answered while their access lasts; **expiry never deletes a quarantined
record, its process identities or its files**.

1. Find the key in the startup report's `worker executor: unresolved <key> …` lines (the startup report above):
   `<taskId>-<seq>` for an execution, `entry-<sha256 of the entry name>` for an unowned entry. Each such line is
   the service telling the operator to run the command below for that key.
2. Establish that nothing of it runs: no process of the recorded supervisor identities (`ps -o pid,pgid,lstart,args
   -u pocworker`, read-only). For an unowned entry **the operator's statement is the only containment evidence**:
   look at the entry's name and age (`sudo ls -la /run/proof-of-call-worker-run`), and do not open, print or copy
   the files inside — they can hold the payment header and the response plaintext.
3. **Stop the worker service first** (`sudo systemctl stop proof-of-call-worker`; a stop kills a call in
   progress, so pause and drain first if one could be running — "Planned maintenance on the worker" below). The
   command takes the task store's owner lock (`<WORKER_DATA_DIR>/owner.lock`) and the execution store's
   single-instance lock exactly as the service does, **once, without waiting**: while either is held by a live
   process — the running service, or another copy of the command — it refuses with exit status 3 and changes
   nothing. A lock left by a dead process is taken over, as at a service start.
4. Run `executor-resolve <key>` (coordinator decision 2026-12-05: the key form of tasks 4A and WK3, which an
   unowned entry needs since it has no task) **as the service's user (`pocworker`), with the service's
   environment** — the variables of `/etc/proof-of-call-worker.env` — and from the unit's working directory: the
   entry point is the unit's `ExecStart=` (`agents/worker-service/src/main.ts`) with the arguments
   `executor-resolve <key>`. It needs the same directories, the identity key (a recovered call's statement is
   signed) and the right to signal the service's own process groups. The environment file is readable by root
   only; an invocation that gives the command those variables as `pocworker` has not been tried on a host. What
   it does, in this order:
   - **First the service's own startup reconciliation** (design 7.4 (i)–(vii)): nothing is started; every owned
     residue whose recorded process groups are confirmed gone is cleaned up — **this can close other owned
     obligations too, not only the one named**, and the collector's first pass runs; an unexpected entry is
     quarantined — except one whose name the store cannot record, which is left in place under the reason
     `run_root_unexpected_entry` with no quarantine and no key (see "Residue in a run root that is not the tmpfs").
     **It never removes an unowned entry** (one no execution record owns), named or not: automatic recovery may not
     clean those. If the named key was an owned obligation that this reconciliation closed, the command reports it
     `resolved` all the same. **So the store and the run root may already have changed when the command reaches the
     named key, whatever its outcome.**
   - **Then the resolution of the named key**, through the executor's `resolve` — the only route to the runner's
     operator-authorized path. For an execution, its recorded process groups are checked again; if one cannot be
     confirmed gone, nothing is deleted. For an unowned entry, the command first prints the entry's name and says
     that running it is the operator's statement that nothing of that entry is running and that the entry is
     removed now, and then removes it.
   - Output: fixed lines on stdout. The startup's own diagnostics come first, as in the service's startup report
     (`worker executor: ready` or `worker executor: not enabled`, and possibly `worker executor: storage fault (…)`
     or other `worker executor: …` lines); the command's own lines begin `executor-resolve: `. After `resolved` a
     line says whether the executor would now be ready (`the executor is ready; start the service`, or `still not
     enabled (<reasons>)`). Usage, configuration and lock refusals go to stderr.
   - Without a key, or with an unknown one, it lists the keys still outstanding (`executor-resolve: outstanding:
     …`). Without a key the reconciliation above has still run. A key that is not 1–200 characters of
     `A-Z a-z 0-9 . _ -`, or more than one argument, is a usage error before anything is opened.
5. Exit status and outcome:

   | Exit | Meaning |
   |---|---|
   | `0` | `resolved` — cleanup confirmed, the obligation is closed (the quarantine or record is resolved, the slot released if it held one) |
   | `1` | `unconfirmed` — **the completion of the named obligation could not be confirmed**; cleanup or record resolution may already have occurred (a quarantine record is resolved before its slot is released, and an execution record is published `cleanup: "done"` before its slot is released, so a later failure still answers `unconfirmed`). Do not assume the key remains outstanding: the next start's report shows what is. The executor stays off. It does NOT mean that nothing was deleted or changed, nor that a process necessarily remains. Causes: a recorded process group could not be confirmed gone (then nothing of that obligation is removed); the entry could not be removed; the entry was removed but the directory sync that follows failed; the files were cleaned but the store write that records it, or the slot release, failed; the quarantine record or the store could not be read. The startup reconciliation before it may also have changed other obligations. Look again (read-only: `ps` as in step 2, the run root's listing) before deciding what to do; never force anything. (A `worker service failed to start: …` line on stderr with status 1 is an unexpected error, not this outcome) |
   | `2` | usage or configuration: no key or a malformed one, more than one argument, an environment the service would refuse, or no executor configured (`WORKER_EXECUTION_DIR` not set) |
   | `3` | a lock is held: the service (or another command) is running. Stop it and run the command again |
   | `4` | `unknown` — no outstanding cleanup has this key (a wrong key); nothing is done for that key, but the startup reconciliation and collection before it may have changed other obligations; the outstanding keys are listed |

6. **Then start the service.** Its startup evaluates readiness again; read the startup report as in K5 step 3.

Never resolve anything by deleting files in the run root or the execution directory by hand.

### Planned maintenance on the worker: pause, drain, then the switch

A stop or restart of the worker kills a call in progress (the unit's
`KillMode=control-group`): **that call was paid and ends not verified; nothing is refunded**, and it is never run
again. So every planned stop, restart or switch-off goes in this order:

1. **Pause:** put the pause file in place (temporary file, then rename). From then: no v2 acceptance and no new
   reservation (`executor_off`); **a reservation already granted is honoured** and its call runs to its end.
2. **Wait for the drain line** — logged once per pause, `worker executor: drained (pause file present, no
   reservation live, no call before cleanup done)`, and `{"executor":"drained"}` in the health answer: no
   reservation live
   and no call before its cleanup is done. Nothing else counts ("no call right now" is not a drain).
3. Restart, stop, or **the hard switch**: `WORKER_EXECUTOR=0` and a restart. With `0` the startup still runs in
   full (records loaded, the run root reconciled, residue removed once its processes are confirmed gone);
   reservations and first hand-overs answer `executor_off`; identical replays and `execution_state` keep answering
   from retained records until their retention ends. Keep the execution directory and the run root mounted.
4. **Resume explicitly:** remove the pause file and verify the health answer. Where the file is kept on purpose,
   say so in the record.

The hard switch without the drain is a disruptive stop: in-flight calls end `failed` (paid, not verified) and live
reservations are dropped. Record it as such.

### Rollback (each step: owner go-ahead required; nothing is restored, nothing is deleted)

*(The witness's stage and pause handling for this mode are WS2's, the worker's pause file, drain line, hard switch
and recovery WK2's and WK3's: built, not yet run on any host. The restarts, reloads and unmount are ordinary
systemd, Caddy and mount operations.)*

1. **Witness `withdraw`** (the pause file, as above): no toolkit buys anew in either mode.
2. **Worker pause file** (worker step 1): no new reservation.
3. Wait for the later of the witness's two waits (the requester-executor rule, and 180 s for this mode).
4. **Witness `pause`**, then wait for `"drainComplete": true` on the witness **and** the drain line on the worker.
5. **Both switches:** `WITNESS_WORKER_EXECUTOR=0` (restart of the live service at a moment with no demo run in
   progress), and the worker's hard switch. Then remove the pause files, or keep them; record which.
6. **Keep the `@grant_*` blocks**: they serve the owner's grant view, which requesters need to verify and audit
   what they bought (removing them gives that up, and does not end attached streams). Keep `grants/` on the
   witness and the execution directory on the worker; archive, never delete.
7. Unmount the run root only after the worker has restarted at `0`, its reconciliation removed every entry, and no
   quarantine is left. Never unmount it with entries in it.

### Emergency

- **Witness side:** as "Emergency termination" of the requester-executor rollout: write `pause` first; stopping
  Caddy is the only immediate cutoff known — **shown by B3 for the session route only, assumed and not verified for
  the grant stream** — and it takes the whole public surface down, including the demonstration worker's MCP route.
  A stream cut is the purchase's one session: paid, not verified, nothing refunded.
- **Worker side:** stopping the worker unit kills its call at once (paid, not verified) — that is systemd's
  `KillMode=control-group`. The recovery described next is WK3's (built; not yet run on Linux). The run directory — with
  the order file (the payment header) and possibly the response plaintext — stays on the tmpfs until the next
  start's recovery removes it once the processes are confirmed gone. So **start the worker again** (at `0` if it is
  to stay off) so that recovery runs; do not leave a stopped worker with residue, and do not delete the residue by
  hand.

### What to watch

*(The startup report, the drain line and the quarantine listing are WK2's and WK3's; the witness's counts of
grantee work WS2's; built, not yet run on any host. `systemctl` and `df` are the host's.)*
On the worker: the startup report (any `not enabled (…)` reason, any `unresolved <key>` line), the drain line, any
`storage fault (…)` or `cleanup of a call could not be confirmed` line, the unit's memory peak
against WX-3's figure, and the run root's usage (`df -B1 /run/proof-of-call-worker-run`). On the witness: the drain
read, any `verifier_unreachable` or `interrupted` session end. No task adds monitoring of the new events; that is a
runbook item of WF1 and WF2 (tasks section 4, "Gaps, stated").

## zUSDC inbound rollout (witness Router, rail `subetha-exact`) — owner go-ahead required for each step

A requester may pay the witness Router's private purchase in test zUSDC (Base Sepolia) instead of test USDC
(specs/requester-executor-design.md section 14). The public `/hire` page, its sponsored requester and the demo's own
paid runs stay on USDC. Testnet funds only. Nothing of this section has been run on the host, and none of it can
start before the owner actions at its end are done.

Files (names and placeholders only):

| File | What changes |
|---|---|
| `live/deploy/poc-router.witness.env.example` | the two settings of the rail, **by name only**: `ROUTER_SUBETHA_EXACT_FACILITATOR_URL`, `ROUTER_SUBETHA_EXACT_TOKEN_FILE` |
| `live/deploy/witness-catalogue.example.json` | per profile, `inbound` entries: USDC on the profile's own `profileId`, and zUSDC (marked `"restricted": true`) on a **second Router profile of the same API**, with `coordinator: { origin, providerId }`. The zUSDC entries are an illustration of step 7 (example profile ids, a placeholder Provider id); they are not installed before it |
| `live/deploy/proof-of-call-live.witness.env.example` | `WITNESS_RESTRICTED_PROFILES` and the allow-list |

### The credential: a Provider registration of the witness's own

- The witness Router pays into the rail through **a dedicated Provider registration made for it** on the
  Coordinator (for example `router-witness`), with that registration's own token and its own settle-caller
  registration. It is separately revocable: if the demo host is compromised, that one registration is revoked and
  nothing else is touched.
- **The main v2 facilitator token is never placed on this host. Neither is the hosted Router's token, nor any other
  registration's.** The demo host is public; only the witness registration's token may be there.
- The token lives in one file on the host (owner: the Router's user, mode 0600, in the directory of the Router's
  other secrets). `ROUTER_SUBETHA_EXACT_TOKEN_FILE` names the path. Its value is never printed, never put on a
  command line, in the start script's text, in a log, in this repository or in a report; checks name the file and
  its mode, not its content.
- The Provider id of that registration is public and is published with the zUSDC catalogue entries (`coordinator.
  providerId`); the example holds a placeholder for it.

### The limits to set first (Z-15)

During restricted acceptance **execution is restricted and the zUSDC purchase is not**. The Router has no restriction
of a profile by principal or by payer, and the witness principal is published. So **a third party who guesses the
unlisted zUSDC profile id can buy on it and then cannot execute: paid, not verified, nothing refunded.** A toolkit
never does this (it buys in zUSDC during this stage only when its own payer is on the published allow-list); the
exposure is to someone calling the Router directly. It is bounded only by limits that exist in the Router today, so
**these are set for the witness's zUSDC profiles before the restricted stage, and the chosen values are written in
the acceptance record** (`evidence/zusdc-zf-a7.md`), together with that sentence:

| Limit | Where | Bound |
|---|---|---|
| the payment cap of the rail | the rail itself | 0.02 zUSDC (20,000 base units) per payment; not configurable upwards |
| the profile's total | the zUSDC profile: its maximum upstream amount plus the maximum fee | at most 20,000 base units |
| requests per minute per source | the rail adapter's `limits` (`requestsPerMinutePerSource`) | chosen for a handful of acceptance calls |
| unresolved orders per source | the rail adapter's `limits` (`maxUnresolvedPerSource`) | as small as acceptance allows |
| the settle budget | the rail adapter's `limits` | about what the acceptance runs need, not more |
| concurrent private sessions | the Router's private `maxConcurrentSessions` | the figure `WITNESS_VERIFIER_SESSIONS` repeats |

The exact setting names are those of the Router's deployment note for the build being deployed; read them there,
do not guess them from this table.

### Steps

1. **Read-only first:** as step 0 of the witness rollout; plus the Router checkout's commit and that it is a build
   with the private `subetha-exact` path merged in the Router repository (the merge is the owner's).
2. **The registration and the token file** (owner, on the Coordinator and on the host): as above. Check, read-only:
   `stat` shows the file's owner and mode 0600; nothing prints it.
3. **Build** the Router at the merged commit in a **new** directory next to the current checkout (as step 2 of the
   witness rollout: record the commit, install, build, its own tests). The current checkout stays untouched for
   rollback. Nothing runs from the new directory yet.
4. **Drain**, as "Before every Router restart" above, steps 1–3, **with its rules for requester-executor sessions
   whenever such sessions are possible**: the planned-maintenance order (`withdraw`, the wait, `pause`) up to drain-complete first; the
   pause file kept through every restart from here to step 8; `WITNESS_REQUESTER_EXECUTOR=0` set with the pause's first
   restart; paid work and witness admission paused; the `@router_buy` block removed; the pause confirmed; every
   purchase past its Router deadlines, `"drainComplete": true` in the drain read.
   If the pause file and the status port are not configured in the deployed environment this drain can cut a paid
   session; configure them first (one ordinary restart at a moment the owner accepts, recorded as not a drain).
5. **Switch the Router to the new build**, exactly as step 3.2 of the witness rollout — the old build does not know
   the rail and must never be started with its settings:
   1. point the unit's `WorkingDirectory=` **and** the start script's own `cd` at the new directory, and
      `SUBETHA_ROUTER_DIR` in `/etc/proof-of-call-live.env` at the same checkout (the demo's requester tool imports
      the Router's client from it);
   2. add one zUSDC private profile per demo API, the two settings of the env example, and the limits of the table
      above, to the configuration the new build reads. **The journal path stays the same** (same file, never a copy,
      never a backup restored);
   3. `sudo systemctl daemon-reload` (the unit file changed).
6. **Restart** the Router (`sudo systemctl restart poc-router`), then **verify the running build** (read-only)
   before anything else:
   - `systemctl show poc-router -p WorkingDirectory` and the running process's working directory
     (`readlink /proc/<main pid>/cwd`) are the new directory, and its commit (`git -C <new directory> rev-parse
     HEAD`) is the merged commit recorded in step 3;
   - the Router's start line and its listing show the zUSDC profiles and the rail; a build without the rail would
     not show them — if they are missing, or any check of this step fails, **stop and keep purchases closed**
     (the pause file, the removed `@router_buy` block and the paused services stay as they are). The new build has
     already started on the journal and may have written to it, so going back to the old build is a journal
     downgrade and has the same gate as in the rollback below: **only if the Router repository states that the
     older build reads a journal the newer one has written** — then remove the rail settings and profiles, put the
     unit, the `cd` and `SUBETHA_ROUTER_DIR` back to the old directory, `daemon-reload`, restart, repeat the
     checks of step 3.4 of the witness rollout, and re-open without zUSDC as step 8 does. **Without that statement
     the old build is not started:** the new build stays, purchases stay closed, and the fault is diagnosed on it
     (with the rail settings and zUSDC profiles removed and a restart of the new build, if that is what brings it
     back to the state before step 5). The journal is never replaced by a backup;
   - `ss -ltnp` shows the Router on `127.0.0.1:8510` and `127.0.0.1:8511` only; the journal file is the same file
     (same inode) and has grown;
   - one **unpaid** quote on a zUSDC profile names the rail `subetha-exact`, the network `eip155:84532` and the
     zUSDC asset; after the re-open of step 8, one demo `verified` run in USDC still ends as before.
7. **The witness side, restricted — the catalogue entries and the restriction settings together, in one restart**
   (the live service is still paused from step 4, and so is session admission: the pause file is still there): add the zUSDC `inbound` entries to
   `/srv/poc/witness-catalogue.json` as the example shows them, with `"restricted": true`, **the real second
   profile ids of step 5** (the example's are illustrations) and **the real `coordinator.providerId`** of the
   witness registration (the example's is a placeholder), and bump the catalogue's `version`; in the same edit set
   `WITNESS_RESTRICTED_PROFILES` to exactly those profile ids and `WITNESS_REQUESTER_EXECUTOR_PAYERS` to the
   dedicated acceptance payers (the allow-list and its privacy note above apply unchanged: the list is published).
   **The catalogue entries and `WITNESS_RESTRICTED_PROFILES` must reach the service in the same restart, and
   must agree exactly** (the profile ids of the entries marked `"restricted": true`, and the list, as sets): with
   entries and no list, a list and no entries, or one id spelled differently, **the live service does not start**
   (it exits with status 2 and the public demo is down until it is corrected). Compare the two by eye before the
   restart, and read the journal after it. The allow-list is not part of that check: with it empty the service
   starts and nobody can execute on those profiles. `routerRecipient` in the
   description stays the USDC recipient. Check after step 8's restart of the live service: no `witness: …` configuration line in the journal;
   `restricted.profiles` equals the marked entries' profile ids, `restricted.payers` is the list; a 0.1.2 toolkit still lists the APIs and still pays USDC
   on the profiles' own `profileId`.
8. **Re-open**, in the order of "Before every Router restart": the environment lines back (with the stage noted in
   step 4, and step 7's settings) and the restart of the live service, which comes up still paused; step 7's
   checks; the pause file removed and session admission verified; **the `@router_buy` block and the Caddy reload
   last**. Then the paid acceptance run (task ZF, A-7): one hire from a user
   machine through the public witness, paid in zUSDC by a listed payer, in requester-executor mode; verified, audit
   clean, the inbound payment visible on chain, the record and the report saying "test zUSDC". Watch orders
   released and completed with the Router's own inspect tool; no token in any output.
9. **Public availability of the asset** (a later, separate go-ahead): remove `"restricted": true` from the entries
   and the profile ids from `WITNESS_RESTRICTED_PROFILES` together, in one restart (through "Before restarting the
   live service"); never one without the other — the service does not start on a disagreement.

### Rollback

- **The asset off:** the catalogue entries, the restriction settings and the Router's zUSDC profiles go together,
  after a drain — never the entries alone (a list naming profiles the catalogue no longer marks is the
  disagreement step 7 warns of: the live service would not start), and never the restriction alone (a profile that is still enabled in the Router and no longer
  restricted could be executed by anyone who buys on it). In this order:
  1. the drain of step 4, so that no purchase on any profile is in flight and none can still attach or execute
     within its deadlines;
  2. disable the zUSDC profiles in the Router (on the new build, same journal). **If the rail itself is to go, or
     the old build is to come back, it is done here, in this same drain, before anything is re-opened** (next
     bullet). Then restart the Router and check it;
  3. in one edit, remove the zUSDC `inbound` entries from the catalogue (bump its `version`) **and** their profile
     ids from `WITNESS_RESTRICTED_PROFILES` (and the allow-list, if no restriction is left that uses it);
  4. re-open as step 8. Check: the service started (no `witness: …` configuration line); no zUSDC entry;
     `restricted.profiles` without those ids (and no `restricted` object at all if nothing is restricted any more);
     an updated toolkit and a 0.1.2 one both read the description.
  A toolkit set up for zUSDC then refuses before any quote (`inbound_asset_unavailable`); it never falls back to
  USDC by itself. Reading the state of earlier sessions and executions never consults the lists, so owners of
  earlier purchases keep that.
- **The rail off in the Router** (optional): removing the two rail settings, and going back to the old checkout,
  are Router restarts and belong **inside item 2 above, before item 4 re-opens service**. **If service has already
  been re-opened, a fresh, complete drain as "Before every Router restart" comes first** — USDC purchases are in
  flight again, and a Router restart loses the in-memory hand-over of every purchase not yet past its session.
  The zUSDC profiles are disabled before the settings are removed. Going back to the old checkout is done only with
  the rail's settings and profiles removed first, and only if the Router repository states that the older build
  reads a journal the newer one has written; otherwise the newer build stays. The journal is never replaced by a
  backup.
- Every restart of the live service and every Caddy reload in this rollback goes through "Before restarting the
  live service" whenever requester-executor sessions are possible.
- **The token:** revoking the witness registration on the Coordinator is the owner's action and needs nothing on
  the host; the file is then removed.

### Owner actions (nothing here is done by an agent without the owner's explicit go-ahead)

| Action | Needed for |
|---|---|
| Approve each change to the demo host for the mode: the Caddy route, each stage of the switch, each restart | the requester-executor rollout, every step |
| Register the dedicated witness Provider (`router-witness`) and its settle caller on the Coordinator; place its token file (0600) on the demo host — never the main token | zUSDC steps 2 onwards |
| Approve the Router build with the private `subetha-exact` path on the witness Router: merge in the Router repository, the drain, the profiles and settings, the restart | zUSDC steps 3–6 |
| Fund the paying keys with test zUSDC on Base Sepolia: a little test ETH for three transactions, then mint → approve → wrap of test USDC (paying itself needs no ETH) | the zUSDC acceptance run |
| Merges in both repositories; npm publication of the toolkit release | general availability |

Also never done without that go-ahead: Caddy or DNS changes; placing or reading a facilitator token (file names
only); registering a Provider; minting, approving, wrapping or moving funds.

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
