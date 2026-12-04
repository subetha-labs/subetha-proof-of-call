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
| `live/deploy/witness-catalogue.example.json` | `/srv/poc/witness-catalogue.json` (`WITNESS_CATALOGUE_FILE`) |
| `live/deploy/poc-router.witness.env.example` | lines added to the witness Router's environment (`/srv/poc/start-router.sh`) |
| `live/deploy/proof-of-call-worker.service` | `/etc/systemd/system/proof-of-call-worker.service` |
| `live/deploy/proof-of-call-worker.env.example` | `/etc/proof-of-call-worker.env` (root, 0600) |
| `live/deploy/witness.Caddyfile` | a second site block in `/etc/caddy/Caddyfile`, and two lines in its global log filter |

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
   file (`/srv/poc/witness-catalogue.json`, readable by `proofofcall`). Each profile must be a full paid-API entry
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
   (the demo block is not changed). `sudo caddy validate --config /etc/caddy/Caddyfile`, then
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
   tombstones 90 days): unset `WITNESS_PORT` (the gateway is no longer mounted; the demo runs as before, without the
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
