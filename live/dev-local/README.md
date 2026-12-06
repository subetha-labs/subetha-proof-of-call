# dev-local: one supervised worker-executor run on one Mac

LOCAL DEVELOPMENT ONLY. This directory starts the witness, the worker service and a public tunnel to the worker on
a developer Mac, so that one requester can hire the worker in worker-executor mode against a local Router. Nothing
here is a deployment. The production wiring is in `live/src/main.ts` and `live/deploy/`.

## What differs from production

| Production | Here | Why |
| --- | --- | --- |
| Containment check (`/proc/self/cgroup`, design 5.3 step 1) before restart recovery | **Removed: replaced by a check that always passes** (`witness.ts`, the test seam `containment`) | Linux-only. On macOS it fails closed and the witness does not start. This is not a weaker form of the check: nothing at all confirms that a previous instance and its `delivery` children are gone before restart recovery runs, so restart recovery can run while sessions of the previous instance are still live. Before you start a new witness, stop the old one and its `delivery` children yourself. A witness started this way has none of the production restart guarantee and must never serve anyone but you. |
| Witness inside the live service (D1-A), with an https origin behind Caddy | Standalone `witness.ts`, origin `http://127.0.0.1:8610` | The launcher refuses any origin that is not http on loopback, and any `WITNESS_ALLOWED_HOSTS` entry that is not a loopback host. `run.sh` points the tunnel only at the worker's `WORKER_PORT` (read from `worker.env`) and refuses when that port is one the witness env file configures (gateway, drain read, Router facts listener). |
| Worker at a fixed https endpoint | A `cloudflared` **quick tunnel** (`https://<random>.trycloudflare.com`) to `127.0.0.1:8790` | Temporary. Each tunnel restart gives a new URL, so `WORKER_ENDPOINT` and the ENS `agent-endpoint[mcp]` record must both change. |
| Worker run root on a capped tmpfs; `capped` storage | `WORKER_EXECUTOR_STORAGE=unbounded-local`, run root is a plain directory | Accepted only with a loopback listener and loopback witness origins. No storage maximum is published. |
| Witness, worker, requester and Router on separate hosts and users | **All on one machine, as one user** | Process and file separation between the parties is not exercised. |
| Witness host never runs a worker executor (WO-1) | It does here | Local only. |

## Ports

| Port | What | Bound to |
| --- | --- | --- |
| 8610 | witness (`/v1/witness`, grants, sessions) | 127.0.0.1 |
| 8611 | witness drain read (`/v1/session-drain`) | 127.0.0.1 |
| 8541 | the local Router's private facts listener (`ROUTER_PRIVATE_FACTS_PORT`). The Router opens it; the witness only reads it | 127.0.0.1 |
| 8790 | worker service (`POST /mcp`, `GET /health`) | 127.0.0.1, public through the quick tunnel |

## Files

- `witness.ts`: the dev launcher (the containment seam, `startShared`, then `startWitnessServer`).
- `witness.env.template`, `worker.env.template`: copy each to `<run dir>/witness.env` and `<run dir>/worker.env`, then fill them in. `run.sh` never sources them: it checks each file (only empty lines, `#` comments and `NAME=value` lines, each name once; values literal, spaces and commas included, with no `$`, backtick, quote, backslash, `<` or `>`; no `export`), refuses anything else with the file and line number, and starts the service with exactly those pairs. The tunnel guard reads the same checked pairs; `WITNESS_PORT` and `WITNESS_ROUTER_FACTS_PORT` are required. Neither holds a secret; the worker's key is referenced by its path.
- `witness-catalogue.local.json`: one profile, `eth-snapshot`, with a USDC entry (`priv-a-x402-get`) and a restricted zUSDC entry (`priv-a-zusdc-get`, coordinator providerId `router-hosted`).
- `run.sh`: `start|stop witness|tunnel|worker`, `stop all`, `status`. Each process, `cloudflared` included, starts from an empty environment (PATH and HOME only), the Node services plus their env file. The tunnel's target port is the worker's `WORKER_PORT`; `DEV_LOCAL_TUNNEL_PORT`, if set, must equal it. Writes `<run dir>/<name>.pid`, `<run dir>/logs/<name>.log` and `<run dir>/tunnel.url`.
- `ens-register.sh` (a thin wrapper of `ens-send.ts`): registers a new subname (default label `worker-local`; that name is registered since 2026-12-06, so a plan for it now refuses) and sets its records. `ens-send.ts` does the whole workflow in one process: it builds both calldatas itself (there is no raw calldata argument), refuses a label that is owned, checks again right before sending, sends the registration, and writes records only for the name it registered in that invocation. `plan` (the default) reads and simulates and sends nothing. `send` sends the two Sepolia transactions from the ENS manager. The key is read only inside `ens-send.ts`.

Run dir: `$DEV_LOCAL_RUN`. The default is `subetha-poc-dev-local` under the system temp directory (`$TMPDIR`, else
`/tmp`), the same in `run.sh` and `ens-register.sh`; `run.sh` creates it with mode 0700. The env files take the
expanded absolute path.

## Start order

1. The local Router, with `ROUTER_PRIVATE_FACTS_PORT=8541`. Not part of this directory.
2. `live/dev-local/run.sh start witness`. Then check it:
   `curl -s http://127.0.0.1:8610/v1/witness`. You should see `modesRestricted: ["worker-executor"]` and
   `restricted.payers` set to the requester payer.
3. `live/dev-local/run.sh start tunnel`. This writes `tunnel.url`. If trycloudflare answers 429, wait a minute and retry.
4. `live/dev-local/run.sh start worker`. The env file has `WORKER_ENDPOINT=@TUNNEL@/mcp`, which `run.sh` fills from
   `tunnel.url`. The log should show `worker executor: enabled`.
5. ENS: `live/dev-local/ens-register.sh plan`, review it, then `live/dev-local/ens-register.sh send`. Check the result:
   `ENS_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com npx tsx packages/identity/src/resolve-cli.ts worker-local.subetha-agents.eth`.
   Its `agent-endpoint[mcp]` must equal the worker's endpoint, and its address must be the worker signer's.
6. The requester hires `worker-local.subetha-agents.eth` with witness origin `http://127.0.0.1:8610`.

## Environment, in short

Witness: `WITNESS_PORT`, `WITNESS_HOST`, `WITNESS_ORIGIN`, `WITNESS_ENABLED=1`, `WITNESS_ROUTER_RECIPIENT` (the
Router's USDC profile payTo), `WITNESS_DATA_DIR`, `WITNESS_TMP_DIR`, `WITNESS_ROUTER_FACTS_PORT=8541`,
`WITNESS_CATALOGUE_FILE`, `WITNESS_EXECUTOR_VERSION`, `SUBETHA_ZKTLS_DELIVERY_BIN`, `SUBETHA_ZKTLS_SRS_DAT`,
`WITNESS_REQUESTER_EXECUTOR=0`, `WITNESS_WORKER_EXECUTOR=restricted`, `WITNESS_REQUESTER_EXECUTOR_PAYERS`,
`WITNESS_RESTRICTED_PROFILES=priv-a-zusdc-get` (must equal the catalogue's restricted entries), `WITNESS_SESSION_STATUS_PORT=8611`,
`WITNESS_SESSION_PAUSE_FILE`.

Worker: `WORKER_DATA_DIR`, `WORKER_SIGNER_KEY_FILE` (the path of the local worker's own key file, never the public
demonstration worker `worker-01`'s), `WORKER_EXPECTED_ADDRESS`, `WORKER_ENDPOINT`, `WORKER_ENS_NAMES`, `WORKER_BRAIN=scripted`,
`WORKER_HOST=127.0.0.1`, `WORKER_PORT=8790`, `WORKER_EXECUTOR=1`, `WORKER_EXECUTION_DIR`, `WORKER_RUN_DIR`,
`WORKER_EXECUTOR_STORAGE=unbounded-local`, `WORKER_WITNESS_ORIGINS=http://127.0.0.1:8610`,
`SUBETHA_ZKTLS_DELIVERY_BIN`, `SUBETHA_ZKTLS_SRS_DAT`, `WORKER_DELIVERY_SHA256`. The worker refuses to start while
any variable named like a Router, payer or funding credential is set.

## Stop everything

`live/dev-local/run.sh stop all` stops the worker, then the tunnel, then the witness. Each gets SIGTERM and up to
30 s. The witness drains admitted executions before it exits. `run.sh status` shows what is left. The ENS subname
stays registered. Its endpoint record points at a dead tunnel URL until the manager changes it.
