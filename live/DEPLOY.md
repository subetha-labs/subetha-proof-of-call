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
6. **A reverse proxy with TLS** in front (Caddy, nginx, a tunnel). The service speaks plain HTTP on loopback.
   Set `LIVE_TRUST_PROXY=1` only when every request passes through that proxy and the proxy appends the client
   address to `X-Forwarded-For`; the service then uses the last hop for the per-address limit. Turn off response
   buffering for `/api/runs/*/events` (server-sent events), or clients fall back to polling. No access log is needed;
   paths carry only run ids.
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
| `LIVE_TRUST_PROXY` | unset | `1` = take the client address from the last `X-Forwarded-For` hop |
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
# SIGTERM lets the current run finish (bounded by the step timeouts) before the process exits.
TimeoutStopSec=330
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/proof-of-call-live
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
```

With `LIVE_DATA_DIR=/var/lib/proof-of-call-live` and `DEMO_USAGE_FILE=/var/lib/proof-of-call-live/router-usage.log`
in the environment file. `PrivateTmp` is fine: the tools write only under the data directory.

## Checks after starting

```bash
curl -s http://127.0.0.1:8600/healthz
```

```bash
curl -s 'http://127.0.0.1:8600/api/start?scenario=refused&confirm=yes'
```

Read the run it names until `state` is `done`: the result must be `refused_before_payment`. Then one `verified`
run through the public address, and open its two transaction links.

Before pointing people at it, run the launcher's read-only preflight for each API on the host
(`npx tsx demo/preflight.ts <dir> --live`, see `demo/RELIABILITY.md`): Router, API offer, caps, clock, balances.

## Stopping and pausing

- Pause new runs without stopping: set `LIVE_DISABLED=1` and restart the service. Old runs stay readable.
- Stop: `systemctl stop` (SIGTERM). The run in progress finishes first. A run interrupted by a crash is shown as
  failed (`service_restarted`) after the next start, and its private files are deleted at start.

## Known gaps

- **Not deployed anywhere public yet.** It has been run on the development machine only (macOS, arm64).
- **The lab binary exists only as a macOS arm64 build** on that machine. A Linux host needs its own build of
  `delivery` from the zkTLS lab repository (not public at the time of writing), and the Router on that host must be
  configured with that build's SHA-256.
- **Memory.** The proof step of a verified run and the Router run on the same host; the hosted testnet Router's
  machine (about 1.8 GB of RAM) has not been tried with it.
- **The health endpoint only says the process answers.** It does not check the Router, the API or the balances;
  use the preflight above.
- **The per-address limit trusts the proxy's `X-Forwarded-For`.** Behind a shared proxy or NAT, visitors share a
  limit; the global hourly limit and the daily budget still bound the cost.
- **An API failure costs one call.** If the API answers the paid request with something other than 200 (seen once
  in about 27 calls with the ETH snapshot Provider), the run ends as not verified and the amount is spent.
- **The Router's limits are paced from the service's own notes.** Other callers of the same Router principal
  (a launcher run on the same host that writes a different notes file) are not seen.
