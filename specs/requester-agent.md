# Requester agent: the owner's own agent hires a worker

Status: built and run on Base Sepolia on 2026-12-04 (branch `requester-agent`). Not reviewed independently yet.

## 1. Requirement

The owner's words (2026-12-04): from a requester agent the owner controls, hand a subagent it starts, or an outside
agent service, a spending limit and the Providers it may use; have it use the Providers through the Router; and
verify what the subagent or outside agent did.

Until now the public demo showed the opposite seat: a visitor's agent is the worker, and the team's server is the
requester with a fixed mandate. This slice puts the owner's agent in the requester's seat.

## 2. Who runs what today (facts from the code at `c5d1bad`)

In every flow the paid call's TLS session is run by the lab binary's `executor-session`, started by the worker step
(`agents/worker/src/work.ts`, `workOnCall`). The Router's Verifier listens on loopback, so that process is always on
the Router's host.

| Flow | Who chooses the calls | Which process runs the TLS session, on whose machine | Who holds the one-time payment credential |
|---|---|---|---|
| (i) Two-process CLI (`requester plan-call` / `worker work`) | The operator (one fixed API) | The worker process, same host as requester and Router | Requester until hand-off, then the worker process |
| (ii) Local agent mode (`requester serve-task` / `worker agent`) | The worker's brain: a model or a script, inside the worker process | The worker process (per call), same host | Same as (i); the brain itself never sees it |
| (iii) Live service, three scenarios | The visitor picks a scenario | A worker CLI child process on the service's host | The service's requester child, then its worker child |
| (iv) Live `/mcp` agent tasks | The visitor's own model, remotely, through `call_paid_api` | A worker CLI child process on the service's host, on the model's behalf | The service's processes only; never sent to the visitor's model |

What the worker can and cannot do, and what the verdict therefore says:

- A worker process (i, ii) holds the final order with the payment header for one call. It can decline to run the
  session (then there is no proof bundle and the call is not verified), or use the header outside the witnessed
  session (the loss is bounded to that call). It cannot make a session to a different host, path or method verify,
  cannot make the Router pay an API outside the mandate, and cannot change the requester's ledger.
- In (iii) and (iv) the visitor never runs a session. In (iv) the visitor's model can only choose which allowed API
  is called and what the answer says. The verdict is about calls the service made for it.
- A verified call says: the named API was called with the payment credential issued for this purchase, in a session
  the Router's Verifier witnessed; it answered 200; the requester decrypted the proven response itself. It does not
  say who ran the session.

**Constraint.** The executor must reach the Verifier, and the Verifier listens on the Router's host only (exposing it
is out of scope in the Router's zkTLS documents). So an agent on another machine cannot run a verifiable call itself
today. It can only ask a process on the requester's host to run the call for it.

## 3. Design

`agents/requester-mcp/`: an MCP server over stdio that the owner starts on their own machine, next to their Router.
Their agent (Claude Code or any MCP client) gets six tools:

| Tool | What it does |
|---|---|
| `list_providers` | The paid APIs the Router can reach (from an operator file), price per call, and the requester's ceilings |
| `create_mandate` | Terms of a hire: allowed providers, per-call cap, total cap, number of calls, expiry. Spends nothing |
| `hire_subagent` | Starts a worker as a separate process and serves it under the mandate. Returns a task id at once |
| `task_status` | Progress: what the worker asked for, refusals, payments, per-call verdicts. Can wait for the end |
| `get_result` | The worker's answer (untrusted), paid calls from the requester's ledger with zkTLS verdicts and transaction links, each quote matched or not, what was not checked, spending against the caps, the report file |
| `work_order` | Explains the outside-agent case; creates nothing (section 5) |

Worker kinds: `claude-subagent` (a model decides the calls: the existing `worker agent` with the `claude-cli`
brain), `scripted` (calls each allowed API once), `cheating` (hands in a confident answer with made-up values and
no call, for the contrast).

How the requester's agent is bounded (by code, not by the model's care):

- The only way to spend is `hire_subagent`. Inside it every request of the worker goes through the unchanged
  `serveTask` → `planCall`: the mandate check on the Router's quote happens before anything is signed.
- A mandate above the per-call or total ceiling is refused. The sum of the total caps of all hires of one server
  process never exceeds `REQUESTER_MAX_TOTAL_ATOMIC`; finishing a hire does not give room back.
- One hire runs at a time; quotes are paced to the Router's limit.
- The requester's key and Router token stay in the server process. Tool results are built from named fields and are
  withheld if they would contain one of those values.
- The worker process gets the hand-off directory, its own home and the lab locations. It gets no Router address,
  principal, token or funding key. A model worker also gets what the Claude Code command line needs to find its own
  login (the allowlist of `agents/worker/src/brains.ts`).
- The task the worker reads names the APIs it may ask for, never the amounts.

## 4. What a result establishes

- Which calls the requester paid for (its own ledger), and for each whether it was verified.
- Which submitted quotes are whole values of a response the requester decrypted for a verified call.
- What was spent against the caps.

It does not establish that the worker's answer is right, that its sentences mean what the quoted values say, that it
used no other source, or who ran a session. The full lists (`notChecked`, `nonClaims`) are in every result.

Both the requester's agent and a model worker run under the same person's Claude login here, on one machine. The
separation shown is of keys, processes and records, not of organisations.

## 5. Outside agents (not built)

- **(a) Calls made on the outside agent's behalf.** The requester's host exposes a task-scoped worker endpoint; the
  outside agent asks for calls and writes the answer; the session runs on the requester's host. This is what the
  live `/mcp` endpoint already does with the team as requester. It truthfully shows which paid calls were made for
  that agent and which quoted values came from them. It does not show that the agent's own machine made any call,
  and the agent never holds a payment credential.
- **(b) The outside agent runs the executor itself.** This needs the Verifier reachable from its machine
  (authentication, exposure and abuse limits for the Verifier), which the Router's zkTLS scope excludes today. It
  would show that a party holding the credential ran the witnessed session, still not who that party is.

Recommendation: (a) next, as `work_order` returning a task-scoped URL and token for one mandate, reusing the live
service's MCP task code with the owner's mandate instead of the fixed one. (b) only with a Router-side design for
exposing the Verifier.

## 6. Run of 2026-12-04

Record: `evidence/requester-agent-20261204.json`. Claude Code (headless, only these tools) as the requester created a
mandate (ETH and SOL snapshots, 0.012 per call, 0.03 total, 3 calls), hired a `claude-subagent` and then a
`cheating` worker with the same task. Model worker: two paid calls, both verified, four of four quotes matched,
0.022 of 0.03 spent. Cheating worker: a confident answer, no call, nothing spent, none of four quotes matched.
64 seconds for the whole session.
