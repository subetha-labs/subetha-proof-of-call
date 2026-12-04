# SubEtha Proof of Call: requester toolkit

`@subetha/proof-of-call` gives your own agent the requester's side of SubEtha Proof of Call. Your agent hires a
worker agent under a mandate (which paid APIs, how much per call and in total, how many calls, until when). Each paid
API call the worker asks for is paid by **you**, with **your** key, through the SubEtha Router. The call's TLS
session runs on SubEtha's witness, and the zkTLS proof is verified **on your machine** before you decrypt the
response. Base Sepolia test funds only.

> Draft. The package is not published to npm yet; `<version>` stands for the release once it is. Until then, build it
> from this repository (`npm ci`, then `npm pack` in `packages/toolkit`).

## Trust statement

- **SubEtha's witness sees the request and the response of every paid call in plaintext** while it runs the TLS
  session and the proof. It keeps them only in a per-execution temporary directory and removes them afterwards; that
  is an operational control, not a cryptographic guarantee. The witness and the witness Router are run by the same
  operator (SubEtha).
- **The requester keeps its own keys and its own record.** Your funding key stays in a file on your machine and is
  read only when a payment or an execution request is signed. The proof is verified and the response decrypted
  locally; the ledger, the verdicts and the evidence stay in your data directory.
- A paid execution can fail without a proof (a session or proof failure, a restart, a deadline). Nothing is refunded;
  the call is then recorded as not verified.

## Install

Requirements: Node.js 22 or later; macOS arm64 (Linux arm64: building the delivery binary from source is not verified
yet; other platforms are not supported).

1. **Build the zkTLS `delivery` binary** from its public source (the SubEtha Router repository, directory `zktls/`, at
   the commit pinned in this package). `poc setup` prints these steps when it finds no binary:

   ```sh
   git clone https://github.com/subetha-labs/subetha-router.git subetha-router
   cd subetha-router && git checkout 9f111c3d2c604d39d72916421ae51752154847a3
   cd zktls && ./fetch-tlsn.sh && ./fetch-srs.sh && ./build.sh build
   ```

2. **Put your secrets in files**, readable only by you. Never pass a key or token on the command line (`poc` refuses
   an argument that looks like one).

   ```sh
   umask 077
   # one line: your Base Sepolia test key, 0x + 64 hex characters
   $EDITOR ~/.config/subetha/funding.key
   # the witness's published shared Router principal: {"principalId": "…", "token": "…"}
   $EDITOR ~/.config/subetha/router-access.json
   ```

3. **Set up**: checks the prerequisites, shows your payer address and the testnet asset, reads
   `GET <witness>/v1/witness` and shows the witness identity it will trust (its Router recipient address, executor
   version, catalogue and disclosures), checks the delivery binary (`delivery capabilities` must offer `proxy`) and the
   SRS, and writes `~/.subetha-proof-of-call/config.json` (paths and public values only).

   ```sh
   npx @subetha/proof-of-call@<version> setup \
     --witness https://<witness origin> \
     --funding-key-file ~/.config/subetha/funding.key \
     --router-access-file ~/.config/subetha/router-access.json \
     --delivery-bin "$PWD/runner/target/release/delivery" \
     --srs "$PWD/srs/bn254_g1.dat"
   ```

   Add `--pinned-build` to require that the binary is byte-for-byte SubEtha's own build (its sha256 is pinned in the
   package). Your own build normally has a different sha256: the binary is not reproducible across machines.

   To hire workers by ENS name, also give a Sepolia JSON-RPC endpoint: `--ens-rpc-url https://<sepolia rpc>` (https,
   no credentials in the URL's user part), and optionally `--ens-universal-resolver <address>` to override the Sepolia
   Universal Resolver. Setup shows only the RPC's origin. The URL is kept in `config.json` (mode 600); if it carries an
   API key you would rather not store, leave it out and set `ENS_RPC_URL` (and `ENS_UNIVERSAL_RESOLVER`) in the MCP
   server's environment instead: `poc mcp` uses those when set, else the values from setup. There is no default RPC
   and no default worker name.

4. **Add the MCP server** to Claude Code (it reads everything from the configuration; nothing secret on its command
   line):

   ```sh
   claude mcp add subetha-requester -- npx -y @subetha/proof-of-call@<version> mcp
   ```

## Commands

| Command | What it does |
|---|---|
| `poc setup` | Prerequisites, funding key file, Router access file, delivery binary and SRS checks, witness identity shown and trusted; writes the configuration. Spends nothing, downloads and builds nothing |
| `poc mcp` | The requester MCP server over stdio. Before serving it re-checks the witness's Router recipient against the one trusted at setup and the delivery binary's sha256 |
| `poc audit <taskId>` | Read-only audit of a finished task from the saved evidence (re-decrypts with the local binary, re-checks digests, the proof check and the worker's signatures); asks no network service and adds nothing to the ledger |

Data directory: `--data-dir`, else `POC_DATA_DIR`, else `~/.subetha-proof-of-call`. Spending ceilings:
`REQUESTER_MAX_TOTAL_ATOMIC` (default 60000 = 0.06 test USDC for all hires together) and
`REQUESTER_MAX_PER_CALL_ATOMIC` (default 20000).

## MCP tools

| Tool | What it does |
|---|---|
| `list_providers` | The paid APIs in the witness's public catalogue of enabled zkTLS profiles, with your ceilings applied (a profile priced above your per-call ceiling is left out). Costs nothing |
| `resolve_worker` | Read-only: resolves an ENS name on Sepolia at one pinned block (CCIP-Read off) and shows the snapshot a hire would record: name, chain, signing address, block number and hash, MCP endpoint, the worker's own agent-context text (untrusted). Writes nothing, contacts no worker |
| `create_mandate` | Writes the terms of a hire: allowed APIs, most per call and in total, how many calls, how long. Refused above your ceilings. Spends nothing |
| `hire_worker` | Hires a worker by its ENS name under a mandate. `worker` is always the object `{ "kind": "ens", "name": "<ENS name>" }`. The name is resolved again for this hire and its endpoint pinned (a name that does not resolve commits nothing); then the total cap is committed and the task id returned at once while the hire runs in the background. The worker must sign its acceptance with the resolved address before anything is paid; each call it asks for is checked against the mandate, paid with your key, run on the witness and verified by you |
| `task_status` | Progress of a hire: the ENS snapshot, the acceptance and answer signature checks (`pending`, `valid`, `invalid`), each request's state, refusals before payment, each call's verdict. `waitSeconds` (up to 50) waits for the end |
| `get_result` | The worker's answer (untrusted), the ENS snapshot recorded for the hire (name, block, address, endpoint, pinned address) with both signature checks, `reservedCalls`: every call your own ledger reserved budget for, with its zkTLS verdict (a reserved call is not necessarily signed or paid; `consumed` counts every reservation), quote matching, what was not checked, what was spent |
| `audit_task` | The read-only audit of `poc audit`, from the agent |

### Example flow

What an agent does with these tools (amounts in the token's smallest unit, 6 decimals; ids shortened):

1. `poc setup … --ens-rpc-url https://<sepolia rpc>` once, then `claude mcp add subetha-requester -- … mcp`.
2. `resolve_worker { "name": "research.subetha-agents.eth" }` →
   `{ "ensName": "research.subetha-agents.eth", "chainId": 11155111, "address": "0x…", "blockNumber": "…", "endpoints": { "mcp": "https://…/mcp" }, "agentContext": { "untrusted": true, "text": "…" } }`.
   Check the address and the endpoint before hiring.
3. `list_providers {}`, then `create_mandate { "allowedApis": ["<provider id>"], "perCallMax": "12000", "totalMax": "30000", "maxCalls": 2, "expiresInMinutes": 30 }` → `{ "mandateId": "mandate-…", "summary": "…" }`.
4. `hire_worker { "mandateId": "mandate-…", "task": "Report the ETH reference price.", "worker": { "kind": "ens", "name": "research.subetha-agents.eth" } }`
   → `{ "taskId": "task-…", "state": "queued", "worker": { "kind": "ens", "name": "…" }, "ensSnapshot": { "blockNumber": "…", "address": "0x…", "endpoint": "https://…/mcp", "pinnedAddress": "…" } }`.
5. `task_status { "taskId": "task-…", "waitSeconds": 50 }` until `state` is `done` or `failed`. While it runs, `hire.signatureChecks.acceptance` turns `valid` (or `invalid`: the task then fails `worker_not_authenticated` and nothing is paid) and `hire.requests` lists each request with its state.
6. `get_result { "taskId": "task-…" }` → `hire.ensSnapshot`, `hire.signatureChecks` (`acceptance`, `answer`), `reservedCalls` (each with `zkTlsVerdict`), `quotes` (each with `status`, `backed` when the quoted value is a whole value of the verified response), `answerFromWorker` (untrusted), `spent`.
7. `audit_task { "taskId": "task-…" }` re-derives every check from the saved evidence and reports the number of `disagreements` (0 when everything agrees).

### Restarting `poc mcp`

The MCP server keeps its list of hires in memory and does not resume them when it starts again. After a restart
(or a crash) `task_status`, `get_result` and `audit_task` answer `unknown_task` for hires started before it, and a hire
that was still running is not continued: a paid call whose result was not yet collected is not verified by the
toolkit, and its committed budget stays committed (nothing is paid twice). The hire's files stay in the data
directory (`tasks/<taskId>/`): `poc audit <taskId>` still re-checks a finished one from them. Let a hire reach `done`
or `failed` before stopping the server.

## Licences

MIT. The package bundles parts of the SubEtha Router's MIT client code (private-purchase client, x402 signing helper,
intent envelope) from `subetha-labs/subetha-router` at commit `9f111c3d2c604d39d72916421ae51752154847a3`; see
`THIRD_PARTY_NOTICES.md`. The `delivery` binary and the SRS are not part of the package.
