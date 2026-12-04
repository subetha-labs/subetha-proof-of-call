# Requester agent tools (MCP, stdio)

Lets your own agent be the requester: it writes the terms of a hire (which paid APIs, how much), hires a worker as a
separate process, and reads back the worker's answer together with what the requester could establish about it.
Design and limits: [`specs/requester-agent.md`](../../specs/requester-agent.md).

It runs on your machine, next to your SubEtha Router with a zkTLS profile. Testnet funds only.

## Start

Environment of the server process (never put the key or the token on a command line; load them in a small start
script that ends with the `exec` line below):

- the requester's own: `SUBETHA_ROUTER_DIR`, `SUBETHA_ROUTER_URL`, `SUBETHA_ROUTER_PRINCIPAL`, `SUBETHA_ROUTER_TOKEN`,
  `SUBETHA_PAYER_PRIVATE_KEY`, `SUBETHA_ZKTLS_SRS_DAT`, and `SUBETHA_ZKTLS_LAB_DIR` or `SUBETHA_ZKTLS_DELIVERY_BIN`;
- `REQUESTER_PROVIDERS_FILE`: the paid APIs your Router can reach (copy `providers.example.json`);
- `REQUESTER_MAX_TOTAL_ATOMIC`: the most all hires of one server process may be allowed to spend together
  (default 60000 = 0.06); `REQUESTER_MAX_PER_CALL_ATOMIC` (default 20000);
- `REQUESTER_DATA_DIR`: where tasks are kept (default `runtime/requester-agent`).

```bash
exec node --import tsx agents/requester-mcp/src/server.ts
```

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

## What your agent can and cannot do with these tools

- It can only spend by hiring, and only within a mandate under your ceilings. Each paid call is checked against the
  mandate before anything is signed.
- It never receives your key, your Router token or a payment header.
- The worker is a separate process with its own home; it gets the task and the list of APIs, not the amounts.
- A result says which paid calls were verified and which quoted values came from them. It does not say the worker's
  answer is right.
