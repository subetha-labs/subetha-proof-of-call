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
| `create_mandate` | Writes the terms of a hire: allowed APIs, most per call and in total, how many calls, how long. Refused above your ceilings. Spends nothing |
| `hire_worker` | Hires a worker by its ENS name (`{ "kind": "ens", "name": "…" }`) under a mandate. Each call the worker asks for is checked against the mandate, paid with your key, run on the witness and verified by you. *Not available in this draft: ENS workers are integrated next; until then it answers `ens_worker_not_available` and spends nothing* |
| `task_status` | Progress of a hire: requests, refusals before payment, payments, each call's verdict |
| `get_result` | The worker's answer (untrusted), the paid calls from your own ledger with their zkTLS verdicts, quote matching, what was not checked, what was spent |
| `audit_task` | The read-only audit of `poc audit`, from the agent |

## Licences

MIT. The package bundles parts of the SubEtha Router's MIT client code (private-purchase client, x402 signing helper,
intent envelope) from `subetha-labs/subetha-router` at commit `9f111c3d2c604d39d72916421ae51752154847a3`; see
`THIRD_PARTY_NOTICES.md`. The `delivery` binary and the SRS are not part of the package.
