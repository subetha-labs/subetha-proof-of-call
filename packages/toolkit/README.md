# SubEtha Proof of Call: requester toolkit

`@subetha/proof-of-call` gives your own agent the requester's side of SubEtha Proof of Call. Your agent hires a
worker agent under a mandate (which paid APIs, how much per call and in total, how many calls, until when). Each paid
API call the worker asks for is paid by **you**, with **your** key, through the SubEtha Router. In the released
toolkit (0.1.2) the call's TLS session runs on SubEtha's witness (witness-executor mode), and the zkTLS proof is
verified **on your machine** before you decrypt the response. Base Sepolia test funds only. A second execution mode,
in which your machine runs the session too, is built in this repository but not released or enabled: see
[Execution modes](#execution-modes).

## Trust statement

- **witness-executor mode (the released toolkit): SubEtha's witness sees the request and the response of every paid
  call in plaintext** while it runs the TLS session and the proof. It keeps them only in a per-execution temporary
  directory and removes them afterwards; that is an operational control, not a cryptographic guarantee. The witness
  and the witness Router are run by the same operator (SubEtha).
- **requester-executor mode (built from this repository; not enabled on the public witness):** your machine runs the
  TLS session and the proof, and SubEtha's executor is not used. SubEtha's Verifier still sees the request, including
  the payment header SubEtha's Router issued, the status line and the receipt header, and the request with that header
  stays on the witness host. <!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence -->
  The worker you hire receives the response afterwards, and whoever operates it or the provider learns it.
- **worker-executor mode (built from this repository; not in the released toolkit):** the worker you hire runs the
  TLS session and the proof on its own host and receives the payment credential of each call it runs. This
  repository's toolkit source has the option (`--mode worker-executor --acknowledge-worker-executor`, with
  `--acceptance` while the witness restricts the mode); the released 0.1.2 does not, and no worker host runs it. In one
  local session on 2026-12-06 it ran two toolkit hires on testnets, paid in test zUSDC, with every party on one
  machine ([record](../../docs/live-run-20261206.md)). See [docs/HOW-IT-WORKS.md](../../docs/HOW-IT-WORKS.md#worker-executor-mode-being-built), section "Worker-executor
  mode (being built)".
- **The requester keeps its own keys and its own record.** Your funding key stays in a file on your machine and is
  read only when a payment or an execution request is signed. The proof is verified and the response decrypted
  locally; the ledger, the verdicts and the evidence stay in your data directory.
- A paid execution can fail without a proof (a session or proof failure, a restart, a deadline). Nothing is refunded;
  the call is then recorded as not verified. Verification is a statement to someone who trusts SubEtha, not a
  portable or trustless proof.

## Execution modes

**Stage, requester-executor mode:** implemented; automated tests passed; acceptance A-1 pending; not enabled on the public witness. No released toolkit has it: `@subetha/proof-of-call@0.1.2` on npm runs witness-executor mode only.

**Stage, zUSDC inbound:** not built.

Everything below in this section is about the toolkit built from this repository's source, not the released 0.1.2
package, whose setup and commands are those of the sections after this one.

- **Default mode: requester-executor.** `poc setup` selects it when the witness advertises it as generally available
  (`modes` in `GET /v1/witness`) and this machine passes the checks; setup shows both modes' disclosures and the cost.
  Your machine then runs the TLS session and the proof of every paid call.
- **No silent downgrade.** When the witness does not offer the mode (the advertisement is omitted, malformed,
  withdrawn or restricted, or the description cannot be read), setup **stops** and writes nothing. It continues only
  with `--mode witness-executor --acknowledge-executor-plaintext` (interactively: by typing `witness-executor` after the
  notice that SubEtha's executor will see the request and the response in plaintext). **Today the public witness does
  not offer the mode, so a plain `poc setup` of a toolkit built from this repository stops**; pass those two flags to
  use it in witness-executor mode.
- `--mode requester-executor --acceptance`: for restricted acceptance only, when your own payer address is on the
  witness's published acceptance list; setup refuses it for any other address. Never a default.
- A task keeps the mode it was created in; a call is never run in the other mode. If the witness stops offering the
  mode, new calls of such a task are refused before anything is quoted or signed; calls already paid are still
  recovered, verified and audited.
- **zUSDC inbound** (built in this source; the stage line above follows the execution record, where its text task
  CZ2 is not yet recorded): `--inbound zusdc` at setup makes new tasks pay the witness Router in test zUSDC
  instead of test USDC, only when the witness advertises it; setup never selects it on its own and never changes a
  configuration's asset without `--inbound`; a task keeps the asset of its mandate. While the witness restricts it,
  only with `--acceptance` and your payer on the witness's list. There is no pinned recipient: each order's
  receiving address is prepared by the SubEtha Coordinator and compared with the witness Router's quote only,
  bounded by the mandate; the check of that address through the Coordinator is not built. Not offered on the
  public demonstration host. In one local session on 2026-12-06 three purchases were paid in test zUSDC on testnets:
  one Router-only private purchase and two toolkit hires in worker-executor mode
  ([record](../../docs/live-run-20261206.md)). Before that session every Proof of Call payment recorded in the
  repository was in test USDC. Earlier zUSDC payments recorded there were separate Router handover checks on
  2026-12-04, outside the Proof of Call flow.
- **Cost and machine.** The proof runs on your machine: measured on an Apple-silicon Mac, about 4.2 s and 1.5 GiB of
  memory per call; the machine requirement is 2 GiB of free memory. Supported platforms: those with a pinned `delivery` binary
  (macOS arm64, Linux arm64).
- **Slow links.** Not recommended on links around 1 Mbit/s or below: there the session can take longer than the
  payment credential lasts.
- **Paid but not verified.** A purchase allows one session. If the connection to SubEtha's Verifier drops, or your
  machine stops, after the session was requested, or a slow link outlasts the credential, the call is paid but not
  verified, it is never repeated, and nothing is refunded. A data directory whose stopped call left processes that
  could not be confirmed gone buys nothing further, runs no session of a purchase already paid and makes no proof
  until you resolve it.

## Install

Requirements: Node.js 22 or later, on macOS arm64 or Linux arm64 (glibc). Other platforms are not supported.

1. **Install the package.**

   ```sh
   npm install -g @subetha/proof-of-call@0.1.2
   poc --version
   ```

   npm installs the prebuilt zkTLS `delivery` binary for your platform with it, as an optional dependency:
   `@subetha/zktls-delivery-darwin-arm64` or `@subetha/zktls-delivery-linux-arm64`, both at exactly `0.1.0` (about
   50 MB; do not install with `--omit=optional`). No Rust toolchain is needed. `poc setup` accepts the packaged binary
   only when its sha256 equals the value pinned in this package:

   | Platform | sha256 of `bin/delivery` | Built from `subetha-labs/subetha-router` commit |
   |---|---|---|
   | macOS arm64 | `fb330265653d23a8cfbfef05500b408d9e488a7f5d0ba84f2f23f77ac976c92e` | `9f111c3d2c604d39d72916421ae51752154847a3` (`main`) |
   | Linux arm64 (glibc) | `adf6ab438ca36f4fadbc50f17df35b0511bdfeeebabd794d022b080e5caa522d` | `1213cc51b74f4f46e258ab5f0ae769812bee4bb9` (`9f111c3` plus the Linux build scripts) |

   Without a global install, every command also runs as `npx @subetha/proof-of-call@0.1.2 <command>`. Use the same
   package spec each time: the configuration records the absolute path of the binary and its sha256, and `poc mcp`
   and `poc serve`, when they start on their own, refuse to start when the file at that path is gone or has another
   sha256 (run `poc setup` again then).

2. **Fetch the SRS** (the BN254 structured reference string the binary proves and verifies with; it is in no package).

   ```sh
   poc fetch-srs
   ```

   This downloads the first 134,283,392 bytes of `https://crs.aztec.network/g1.dat` (the Aztec Ignition ceremony's G1
   points, the same range `zktls/fetch-srs.sh` in the Router repository fetches) to a temporary file, checks the size
   and the sha256 `7eaff8541602ab48adc5e15892610c1d7ecb1c7335c916c750886a1d3dc1fb25`, and only then moves it to
   `~/.subetha-proof-of-call/srs/bn254_g1.dat`. A download that does not match is removed and refused (a file
   already at the destination is left as it is). Progress goes to stderr. `--out <file>` writes it somewhere else
   (then give that path to setup with `--srs`); the directory must be your own and not writable by group or
   others (a directory of yours with the sticky bit set is accepted), and the destination must not be a symbolic
   link. The download is staged in a private directory next to the destination. A file that is already there is
   reported as verified only when it is your own regular file that no one else can write; `poc setup` checks the SRS
   file it records the same way. Nothing else in the
   toolkit downloads the SRS; `poc setup` only tells you this command when the file is missing.

3. **Put your secrets in files**, readable only by you. Never pass a key or token on the command line (`poc` refuses
   an argument that looks like one).

   ```sh
   umask 077
   mkdir -p ~/.config/subetha
   # one line: your Base Sepolia test key, 0x + 64 hex characters
   $EDITOR ~/.config/subetha/funding.key
   # the witness's published shared Router principal: {"principalId": "…", "token": "…"}
   $EDITOR ~/.config/subetha/router-access.json
   ```

   **Where to get the Router principal:** the two values of `router-access.json` for the public witness are published
   in the repository README, section "Use the public witness":
   <https://github.com/subetha-labs/subetha-proof-of-call#use-the-public-witness>. Copy the JSON line from there; it
   is not repeated here.

   **Test funds:** the address of your funding key needs Base Sepolia test USDC. Circle's testnet faucet gives it:
   <https://faucet.circle.com> (choose USDC on Base Sepolia). `poc setup` prints the payer address to fund. It needs
   no Base Sepolia ETH: the requester only signs a transfer authorization (x402, EIP-3009), and a facilitator
   submits it on chain.

4. **Set up**: checks the prerequisites, shows your payer address and the testnet asset, reads
   `GET <witness>/v1/witness` and shows the witness identity it will trust (its Router recipient address, executor
   version, catalogue and disclosures), checks the delivery binary (its sha256, and that `delivery capabilities` offers
   `proxy`) and the SRS, and writes `~/.subetha-proof-of-call/config.json` (paths and public values only). It spends
   nothing and downloads nothing.

   ```sh
   poc setup \
     --witness https://witness.subethalabs.com \
     --funding-key-file ~/.config/subetha/funding.key \
     --router-access-file ~/.config/subetha/router-access.json \
     --ens-rpc-url https://ethereum-sepolia-rpc.publicnode.com
   ```

   `https://witness.subethalabs.com` is SubEtha's public witness; another witness has another origin and its own
   access values. `--ens-rpc-url` is needed to hire workers by ENS name (more on it below).

   Setup says which binary it uses: `the prebuilt binary of the npm package … is used`, with its sha256 marked
   `(the pinned SubEtha build)`. It finds the SRS at the default location of `poc fetch-srs`; `--srs <file>` (or
   `DELIVERY_SRS_DAT`) names another one.

   A later `poc setup` keeps the choice the configuration records (`deliverySource`: `package` or `own`):

   - A packaged binary must always have the pinned sha256; anything else is refused before it is run. "Packaged"
     means: any path that passes through a `@subetha/zktls-delivery-*` package directory of any npm installation,
     directly or through symbolic links (of the file or of a directory on the way).
   - A configured own build that is gone is not replaced by the package: setup stops and says so. Rebuild it, name
     another one with `--delivery-bin <path>`, or pass `--use-packaged-delivery` to switch to the npm package.
   - A binary whose bytes differ from the ones the last setup recorded is refused, unrun, until you name it again
     with `--delivery-bin <path>` (or switch with `--use-packaged-delivery`).

   To hire workers by ENS name, also give a Sepolia JSON-RPC endpoint: `--ens-rpc-url https://<sepolia rpc>` (https,
   no credentials in the URL's user part; one public endpoint that needs no key is
   `https://ethereum-sepolia-rpc.publicnode.com`), and optionally `--ens-universal-resolver <address>` to override the Sepolia
   Universal Resolver. Setup shows only the RPC's origin. The URL is kept in `config.json` (mode 600); if it carries an
   API key you would rather not store, leave it out and set `ENS_RPC_URL` (and `ENS_UNIVERSAL_RESOLVER`) in the MCP
   server's environment instead: `poc mcp` uses those when set, else the values from setup. There is no default RPC
   and no default worker name.

5. **Add the MCP server** to Claude Code (it reads everything from the configuration; nothing secret on its command
   line):

   ```sh
   claude mcp add subetha-requester -- poc mcp
   # without a global install:
   claude mcp add subetha-requester -- npx -y @subetha/proof-of-call@0.1.2 mcp
   ```

### Alternative: your own build of the `delivery` binary

The binary's source is public (the SubEtha Router repository, directory `zktls/`). To use a binary you built instead
of the packaged one, build it and name it with `--delivery-bin` (or `SUBETHA_ZKTLS_DELIVERY_BIN`); building needs
rustup, git, curl and a C/C++ toolchain. The steps below are the macOS arm64 build, at the commit the pinned macOS
binary was built from (`9f111c3`, the source commit pinned in this package); `poc setup` prints them when it finds no
binary. On Linux arm64 these steps are not verified: the pinned Linux binary was built from commit `1213cc5`, which
adds the Linux build scripts, and its package's README has the Linux steps. Use the packaged binary there.

```sh
git clone https://github.com/subetha-labs/subetha-router.git subetha-router
cd subetha-router && git checkout 9f111c3d2c604d39d72916421ae51752154847a3
cd zktls && ./fetch-tlsn.sh && ./fetch-srs.sh && ./build.sh build
poc setup --delivery-bin "$PWD/runner/target/release/delivery" --srs "$PWD/srs/bn254_g1.dat" …
```

Your own build normally has another sha256 than SubEtha's (the binary is not reproducible across machines); setup
records the sha256 of the file you gave, and `poc mcp` / `poc serve` run only that file. Keep your build outside any
`@subetha/zktls-delivery-*` package directory: any path that passes through one, directly or through symbolic links
(of the file or of a directory on the way), is treated as the packaged binary and must match the pin.

The boundary of that rule: identity by path can never be complete. A binary you name yourself with `--delivery-bin`
(or `SUBETHA_ZKTLS_DELIVERY_BIN`) is your own choice and your own trust decision; setup always prints its sha256 and
says whether it is the pinned SubEtha build (`your own build, NOT the pinned SubEtha build` when it is not). The pin
is enforced for the binary the toolkit finds by itself and for any path that visibly passes through a delivery
package directory. Add `--pinned-build` to make setup refuse a `--delivery-bin` that is not byte-for-byte SubEtha's
pinned build.

### Alternative: build the toolkit from this repository

```sh
git clone https://github.com/subetha-labs/subetha-proof-of-call.git && cd subetha-proof-of-call
npm ci
cd packages/toolkit && npm pack        # builds dist/poc.mjs and writes subetha-proof-of-call-0.1.2.tgz
npm install -g ./subetha-proof-of-call-0.1.2.tgz
```

The source in this repository is ahead of the published 0.1.2 package although its version number is still 0.1.2:
it has the execution-mode selection of [Execution modes](#execution-modes), so its `poc setup` stops against the
public witness unless you pass `--mode witness-executor --acknowledge-executor-plaintext`.

## Commands

| Command | What it does |
|---|---|
| `poc setup` | Prerequisites, funding key file, Router access file, delivery binary and SRS checks, witness identity shown and trusted; writes the configuration. Spends nothing, downloads and builds nothing |
| `poc fetch-srs [--out <file>]` | Downloads the SRS (134,283,392 bytes) to `<data dir>/srs/bn254_g1.dat` or `--out`, and keeps it only when size and sha256 match the pinned values. Runs only when you ask for it |
| `poc mcp` | The requester MCP server over stdio. Started on its own, it re-checks the witness's Router recipient against the one trusted at setup and the delivery binary's sha256 before serving. While `poc serve` runs on the same data directory it is only that service's front end and makes no checks itself: the service made them when it started |
| `poc serve` | The requester as a long-running service on your own machine: hires keep running after the session that started them closes. See below |
| `poc serve submit …` / `status <taskId>` / `result <taskId>` | One request to the running service over its local socket |
| `poc audit <taskId>` | Read-only audit of a finished task from the saved evidence (re-decrypts with the local binary, re-checks digests, the proof check and the worker's signatures); asks no network service and adds nothing to the ledger |

Data directory: `--data-dir`, else `POC_DATA_DIR`, else `~/.subetha-proof-of-call`. Spending ceilings:
`REQUESTER_MAX_TOTAL_ATOMIC` (default 60000 = 0.06 test USDC for all hires together) and
`REQUESTER_MAX_PER_CALL_ATOMIC` (default 20000).

### `poc serve`: the requester as a service

`poc serve` runs the requester in the foreground until SIGTERM or SIGINT (it ignores SIGHUP, so closing the terminal
does not stop it). It makes the same checks as `poc mcp` at start, owns the data directory (one owner at a time),
resumes every unfinished task from its records without paying or reserving anything twice, and writes a size-capped
log to `<data dir>/serve.log`. It listens only on a Unix socket inside the data directory (`serve.sock`); nothing
listens on a network interface. On a stop request no new hire or call starts, and a call in flight is given up to two
minutes to finish.

Recovery after a crash is not unattended in every case. A service that was killed or crashed (rather than stopped
with SIGTERM or SIGINT) can leave its locks behind: the data directory's (`owner.lock`) and, in each task's homes,
the hire's (`hire.lock`), the planner's (`plan.lock`) and a call's decision lock (`verify.lock`). A lock whose owner
process no longer exists, or that was written before the last boot, is taken over on the next start without a
person: the start log lists such a lock of a task's home as `eligible for takeover` (a forecast), the process that
takes a lock over logs `took over … which is gone` once, and the task resumes from its records through the
unchanged resume rules (no purchase repeated, no counter reset, no deadline extended). Still blocked by design: a
lock whose owner is still running; an owner whose pid now belongs to another process (on macOS and on Linux); a
zombie owner; an owner that cannot be identified (also one in another container or on another machine); and a lock
file in the old format left by an earlier build. A blocked data directory is refused, with a message naming the
lock; a blocked lock in a task's home marks the task failed (`stale_lock`) instead of resuming it. If the owner is a
requester that is still running, use it or stop it. Otherwise make sure no requester runs on the data directory,
remove that lock by hand and start again. The start log's line `NOT resumed: lock file(s) left by a process that is
gone` also appears when the lock's owner is still running; check before removing anything. A home quarantined as `cleanup_unconfirmed` (a process of an earlier run could not be confirmed stopped) also still
needs a person: the resolver command for it is specified and not built yet. While anything stays blocked, a call
already paid can pass its deadlines and end paid and not verified. Nothing of this was run on Linux, and a real
reboot was not tested.

```sh
poc serve                                   # terminal 1, keeps running

poc serve submit --name research.subetha-agents.eth --task "Report the ETH reference price." \
  --apis <provider id> --per-call 12000 --total 30000 --max-calls 2 --expires-min 30
poc serve status <taskId> --wait 50         # waits up to 50 s for the end
poc serve result <taskId>
```

`submit` resolves the ENS name, writes the mandate and commits the hire, as `create_mandate` and `hire_worker` do, and
prints the task id; `status` and `result` print what `task_status` and `get_result` return (JSON). Amounts are in the
token's smallest unit. Each of the three exits 1 when no service is running on the data directory. `poc mcp` started
on the same data directory while the service runs forwards its tools to it, so an agent session and the command line
see the same hires.

Sub-workers (the hired worker may ask your requester to hire sub-workers under the same mandate) are off unless asked
for:
`poc serve submit … --delegated --max-children <n> --child-names <ens,…>`, with the sub-worker names allowed
beforehand in the configuration (`poc setup --child-names <ens,…>`).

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

This is about `poc mcp` started on its own. When `poc serve` runs on the data directory, the hires belong to the
service: closing or restarting the MCP session does not touch them, and the service resumes unfinished tasks when it
starts again after a clean stop (after a crash, see "Recovery after a crash" above).

On its own, the MCP server keeps its list of hires in memory and does not resume them when it starts again. After a restart
(or a crash) `task_status`, `get_result` and `audit_task` answer `unknown_task` for hires started before it, and a hire
that was still running is not continued: a paid call whose result was not yet collected is not verified by the
toolkit, and its committed budget stays committed (nothing is paid twice). The hire's files stay in the data
directory (`tasks/<taskId>/`): `poc audit <taskId>` still re-checks a finished one from them. Let a hire reach `done`
or `failed` before stopping the server.

## Licences

MIT. The package bundles parts of the SubEtha Router's MIT client code (private-purchase client, x402 signing helper,
intent envelope) from `subetha-labs/subetha-router` at commit `9f111c3d2c604d39d72916421ae51752154847a3`; see
`THIRD_PARTY_NOTICES.md`. The `delivery` binary is not part of this package: it comes from the optional dependency for
your platform (`@subetha/zktls-delivery-<platform>`, MIT, with the licences of the code it links in its
`THIRD_PARTY_LICENSES`) or from your own build. The SRS is in no package; `poc fetch-srs` downloads it.
