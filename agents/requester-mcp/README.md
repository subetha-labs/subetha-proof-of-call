# Requester agent tools (MCP, stdio)

Lets your own agent be the requester: it writes the terms of a hire (which paid APIs, how much), hires a worker as a
separate process, and reads back the worker's answer together with what the requester could establish about it.
Design and limits: [`specs/requester-agent.md`](../../specs/requester-agent.md).

It runs on your machine, next to your SubEtha Router with a zkTLS profile. Testnet funds only.

## Start

The server reads its settings from the environment. Never put the key or the token on a command line: load them in
a small start script (copy [`start-requester-mcp.example.sh`](start-requester-mcp.example.sh)) that ends by starting
the server. `--silent` matters: standard output belongs to the protocol, and npm's own banner must not be on it.

```bash
exec npm run --silent requester-mcp
```

- The requester's own: `SUBETHA_ROUTER_DIR`, `SUBETHA_ROUTER_URL`, `SUBETHA_ROUTER_PRINCIPAL`, `SUBETHA_ROUTER_TOKEN`,
  `SUBETHA_PAYER_PRIVATE_KEY`, `SUBETHA_ZKTLS_SRS_DAT`, and `SUBETHA_ZKTLS_LAB_DIR` or `SUBETHA_ZKTLS_DELIVERY_BIN`.
- `REQUESTER_PROVIDERS_FILE`: the paid APIs your Router can reach (copy `providers.example.json`).
- `REQUESTER_DATA_DIR`: where tasks and the record of committed hires are kept (default
  `runtime/requester-agent`). One server owns it at a time (`owner.lock`); a second one on the same directory
  refuses to start. A lock left behind by a server that died is not taken over: the next start tells you which
  process the lock names and whether it is running. Remove the lock file by hand, and only while no server is
  running on that directory.
- `REQUESTER_MAX_TOTAL_ATOMIC`: the most all hires of that data directory may ever be allowed to spend together.
  Default 60000 (0.06) when the variable is absent. `0` turns hiring off. A value that is set and is not a whole
  number (empty, negative, malformed) refuses to start; it never falls back to the default.
- `REQUESTER_MAX_PER_CALL_ATOMIC`: the most one mandate may allow per call. Default 20000 when absent; same rule.

Register it with Claude Code (the command is your start script; nothing secret is stored in the registration):

```bash
claude mcp add proof-of-call-requester -- /path/to/start-requester-mcp.sh
```

Then ask your agent, for example:

> You manage a research subagent through the proof-of-call-requester tools. Give it a budget of 0.03 test USDC in
> total (at most 0.012 per call, at most 3 calls) and only the ETH and SOL snapshot APIs. Hire a subagent of kind
> claude-subagent to answer: "Which moved more over the last 24 hours in percent, ETH or SOL? Give both mark
> prices." When it finishes, show me its answer, which paid calls were verified, which quotes matched, what was
> spent, and the report path. Then hire a second subagent of kind cheating with the same mandate and task and show
> the difference.

## The ceiling

Every hire's total cap is written to `hire-budget.json` in the data directory before its worker starts. The sum
never goes down: a hire that spent nothing still used its room, and a restart or a second server finds the same
record. To start over, use a new data directory. If the record is missing where hires already exist, or is not a
valid record, hiring is off until you have looked; the file is never replaced for you.

## What your agent can and cannot do with these tools

- It can only spend by hiring, and only within a mandate under your ceilings. Each paid call is checked against the
  mandate before anything is signed.
- It never receives your key, your Router token or a payment header. Text handed in by a worker that contains a
  payment credential of the task is replaced before your agent sees it, and a report that would carry one is not
  written.
- A result says which paid calls were verified and which submitted claim quotes match whole values in verified API
  responses; it does not establish how the answer was produced. It does not say the worker's answer is right.

## What is and is not separated between requester and worker

- The worker is a separate process. Its environment is built from an allowlist: the hand-off directory, its own
  working directory and the zkTLS lab locations. It holds no funding key, no Router address, principal or token.
- The task the worker reads names the APIs it may ask for, not the amounts.
- The model inside a model worker has one interface: ask for a paid call, or hand in an answer. It has no shell, no
  file access and no network of its own.
- **The worker runs as the same operating-system user as the requester. Its file access is not isolated**: a worker
  program could read or change anything that user can reach, the requester's files of the task included. A model
  worker keeps your home directory, because the Claude Code command line needs its login. The worker programs
  started here are this repository's own code and are trusted to stay inside their directories.
- So what is restricted is the model's action interface, and what is kept apart are keys in the environment and the
  two sides' records. A worker whose program must be assumed hostile needs isolation enforced by the operating
  system (another user, a container or a sandbox), or another machine, which in turn needs a Verifier it can reach.
- Stopping a worker stops its whole process group (the model's command line and the lab binary included) before
  the next hire starts, also when the server is told to stop or its client goes away.
