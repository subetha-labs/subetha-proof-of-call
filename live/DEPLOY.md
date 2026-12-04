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
   demo.example.org {
       # Limits before the service: slow or oversized requests never reach it.
       request_body {
           max_size 4KB
       }
       reverse_proxy 127.0.0.1:8600 {
           # Replace (not append to) whatever the client sent.
           header_up X-Forwarded-For {remote_host}
           # Server-sent events: do not buffer.
           flush_interval -1
       }
   }
   ```

   Check it once from outside: a request with a made-up `X-Forwarded-For: 1.2.3.4` must still be counted under your
   real address (start two more `refused` runs than `LIVE_RUNS_PER_IP_PER_HOUR` allows; the last ones answer 429
   whatever the header says). No access log is needed; paths carry only run ids. If the proxy logs, it must not log
   request bodies.
7. **A writable data directory** (`LIVE_DATA_DIR`): public run records and reports, the budget file, the pacing
   notes. The private working files of a run live under `work/` there only while the run is in progress.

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
| `LIVE_PUBLIC_ORIGIN` | empty | the public origin written into `/llms.txt` (e.g. `https://demo.example.org`) |
| `LIVE_DATA_DIR` | `runtime/live` in the repository | records, reports, budget |
| `LIVE_DISABLED` | unset | `1` = kill switch: no new run is accepted; old runs stay readable |
| `LIVE_DAILY_BUDGET_ATOMIC` | `600000` (0.6 test USDC) | paid runs stop for the UTC day at this spend |
| `LIVE_LIFETIME_BUDGET_ATOMIC` | `3000000` (3 test USDC) | paid runs stop for good at this spend |
| `LIVE_RUNS_PER_IP_PER_HOUR`, `LIVE_RUNS_PER_IP_PER_DAY` | `6`, `20` | per-address limits |
| `LIVE_RUNS_PER_HOUR` | `40` | limit for everyone together |
| `LIVE_MAX_QUEUE` | `8` | runs that may wait |
| `LIVE_RETAIN_RUNS` | `200` | finished runs kept on disk |
| `LIVE_TRUST_PROXY` | unset | `1` = a reverse proxy on this host is in front: on loopback connections the client address is the last `X-Forwarded-For` entry. Needs a loopback `LIVE_HOST` |
| `LIVE_PROFILE_ETH_SNAPSHOT`, `LIVE_PROFILE_HELLO` | `priv-a-x402-get`, `priv-3p-x402-get` | the Router's private profile ids |
| `LIVE_STEP_TIMEOUT_SECONDS` | `150` | limit for one tool invocation |
| `LIVE_TRUST` | `mozilla` | TLS trust set for the API (public PKI) |
| `DEMO_ROUTER_QUOTES_PER_MINUTE`, `DEMO_ROUTER_MAX_SESSIONS`, `DEMO_ROUTER_SESSION_SECONDS` | `3`, `2`, `180` | the Router's limits the service paces against (set them if the Router's differ) |
| `DEMO_USAGE_FILE` | `runtime/router-usage.log` | the pacing notes; give each Router its own file |

## A systemd unit

```ini
[Unit]
Description=SubEtha Proof of Call live demo
After=network-online.target

[Service]
User=proofofcall
WorkingDirectory=/opt/subetha-proof-of-call
EnvironmentFile=/etc/proof-of-call-live.env
ExecStart=/usr/bin/npx tsx live/src/main.ts
Restart=on-failure
RestartSec=5
# SIGTERM: new runs are refused, queued runs are cancelled, and only a run that may already have paid finishes
# (bounded by the step timeouts) before the process exits. After that systemd kills what is left in the unit.
TimeoutStopSec=330
KillMode=control-group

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

With `LIVE_DATA_DIR=/var/lib/proof-of-call-live` and `DEMO_USAGE_FILE=/var/lib/proof-of-call-live/router-usage.log`
in the environment file. `PrivateTmp` is fine: the tools write only under the data directory. Create the user with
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
- Stop: `systemctl stop` (SIGTERM). From that moment new runs are refused (`demo_stopping`), every queued run that
  has not started is cancelled and its reservation released on disk, and a run that is only waiting for the Router's
  limits is cancelled too. Only a run that has reached its paid step is left to finish.
- After a crash (or a kill): at the next start, each run the old process did not finish is shown as failed
  (`service_restarted`). Its budget reservation is still in `budget.json`; it is released only if the stored record
  shows the paid step had not begun, and otherwise stays counted as spent (`payment: unknown`), because the truth can
  no longer be established. Only after that are the old private working files deleted.
- If `budget.json` cannot be read or written, paid runs answer 503 `budget_unavailable` until an operator has looked
  at the file. Do not delete it to "fix" this: it holds the lifetime spend.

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
- **Connection limits.** The service accepts 256 connections, 200 event streams in all and 4 per address; slow
  requests are cut by its header and request timeouts. Anything larger than that belongs in the proxy.
- **The output guard is a detector, not a guarantee** (see `live/README.md`).
- **An API failure costs one call.** If the API answers the paid request with something other than 200 (seen once
  in about 27 calls with the ETH snapshot Provider), the run ends as not verified and the amount is spent.
- **The Router's limits are paced from the service's own notes.** Other callers of the same Router principal
  (a launcher run on the same host that writes a different notes file) are not seen.
