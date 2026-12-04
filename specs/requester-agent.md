# Requester agent: the owner's own agent hires a worker

Status: built and run on Base Sepolia on 2026-12-04 (branch `requester-agent`). One independent review (Codex CLI,
`gpt-6-astra`): REVISE with five must and three should; all eight were applied (section 7).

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
| (ii) Local agent mode (`requester serve-task` / `worker agent`) | The worker's brain: a model or a script, inside the worker process | The worker process (per call), same host | Same as (i); the model inside the worker is not shown it |
| (iii) Live service, three scenarios | The visitor picks a scenario | A worker CLI child process on the service's host | The service's requester child, then its worker child |
| (iv) Live `/mcp` agent tasks | The visitor's own model, remotely, through `call_paid_api` | A worker CLI child process on the service's host, on the model's behalf | The service's processes only; never sent to the visitor's model |

What follows from the protocol, whoever the worker is:

- A worker holds the final order with the payment header for one call. It can decline to run the session (then
  there is no proof bundle and the call is not verified), or use the header outside the witnessed session (the loss
  is bounded to that call).
- It cannot make a session to a different host, path or method verify, and it cannot get the Router to pay an API
  outside the mandate: both are decided by the requester's policy check and the Router's Verifier, not by anything
  the worker hands in.
- A verified call says: the named API was called with the payment credential issued for this purchase, in a session
  the Router's Verifier witnessed; it answered 200; the requester decrypted the proven response itself. It does not
  say who ran the session.

What does NOT follow from the protocol, and depends on where the worker runs:

- In (i) and (ii) requester and worker are two processes of the same operating-system user on one machine. Their
  records are in different directories, and the worker's environment holds none of the requester's secrets, but
  nothing stops a worker program from reading or changing the requester's files. The worker programs of this
  repository do not; that is trust in their code, not a property that is enforced.
- In (iii) and (iv) the visitor never runs a process on the service's host. In (iv) the visitor's model can only
  choose which allowed API is called and what the answer says: the separation there is real, because the only thing
  that crosses is the tool interface.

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

### 3.1 How the requester's agent is bounded (by code, not by the model's care)

- The only way to spend is `hire_subagent`. Inside it every request of the worker goes through the unchanged
  `serveTask` → `planCall`: the mandate check on the Router's quote happens before anything is signed.
- A mandate above the per-call or total ceiling is refused.
- **The ceiling is durable.** Each hire's total cap is written to `hire-budget.json` in the data directory (temp
  file, fsync, rename, fsync of the directory) before its worker starts. The sum never goes down. A restart reads
  it back. One process owns a data directory (`owner.lock`, taken by exclusive creation: of several servers
  starting at once exactly one gets it). An existing lock is never taken over, also not when the process it names
  is gone: the server refuses to start, says which process the lock names and whether it is running, and the
  operator removes the file by hand while no server is running. Closing removes only the server's own lock. A
  record that is missing where hires exist, or that is not a valid record, turns hiring off and is left as it is.
- **Ceilings from the environment** default only when the variable is absent. `0` turns hiring off. A value that
  is set and not a whole number refuses to start.
- One hire runs at a time; at most four are queued or running; quotes are paced to the Router's limit. A hire whose
  mandate ends while it waits in the queue starts no worker.

### 3.2 What a result may contain

- Results are built from named fields.
- The requester knows the secrets of each call from its own home: the payment header handed to the worker (whole,
  and the signature and nonce inside it), the purchase's owner key, the private part of the order id, and its
  decryption keys. Text that came from the worker (answer, claims, quotes, unchecked sentences, refused targets,
  the trace) is replaced by a fixed line when it contains one of them. The verdict is decided on the original text.
- The HTML report is rendered from the same replaced text and checked as a whole before it is written; a page that
  would carry a secret is not written.
- Every result passes a last check against the requester's key, the Router token and all per-call secrets, and is
  withheld entirely if one is found.

### 3.3 The worker process

- Separate process, started without a shell, with an environment built from an allowlist: hand-off directory, its
  own working directory, the lab locations. No funding key, no Router address, principal or token. A model worker
  also gets what the Claude Code command line needs to find its own login, including the operator's home.
- The task it reads names the APIs it may ask for, never the amounts.
- **It runs as the same operating-system user. File access is not isolated.** The worker programs are this
  repository's code and are trusted; what is restricted is the model's action interface inside them (ask for a paid
  call, hand in an answer). A hostile worker program needs isolation enforced by the operating system, or another
  machine with a reachable Verifier (section 5).
- Each worker runs under the live service's supervisor as the leader of its own process group. When the task ends,
  when the worker's time is up, when the server is told to stop or its client goes away: the group gets SIGTERM,
  then SIGKILL after a grace period, and the requester waits until it is gone before the next hire starts. If that
  cannot be confirmed, nothing more is hired until the server is restarted.
- A worker that cannot start, or exits without an answer, ends its task at once (`worker_exited_without_answer`)
  instead of waiting for an idle timeout. Calls that were paid stay in the ledger and in the result.
- The module loader for the worker is resolved to an absolute URL by the server, so the data directory may be
  outside the repository.

## 4. What a result establishes

- Which calls the requester paid for (its own ledger), and for each whether it was verified.
- Which submitted quotes are whole values of a response the requester decrypted for a verified call.
- What was spent against the caps.

It does not establish that the worker's answer is right, that its sentences mean what the quoted values say, that it
used no other source, or who ran a session. The full lists (`notChecked`, `nonClaims`) are in every result.

Both the requester's agent and a model worker run under the same person's Claude login here, as the same user on
one machine. What is shown is the requester's policy and record-keeping around a worker whose model can only act
through a narrow interface; it is not a demonstration of protection against a hostile worker program.

## 5. Outside agents (not built)

- **(a) Calls made on the outside agent's behalf.** The requester's host exposes a task-scoped worker endpoint; the
  outside agent asks for calls and writes the answer; the session runs on the requester's host. This is what the
  live `/mcp` endpoint already does with the team as requester. It truthfully shows which paid calls were made for
  that agent and which submitted claim quotes match whole values in those verified responses (not how the answer was
  produced). It does not show that the agent's own machine made any call,
  and the agent never holds a payment credential. Here the separation is real: only the tool interface crosses.
- **(b) The outside agent runs the executor itself.** This needs the Verifier reachable from its machine
  (authentication, exposure and abuse limits for the Verifier), which the Router's zkTLS scope excludes today. It
  would show that a party holding the credential ran the witnessed session, still not who that party is.

Recommendation: (a) next, as `work_order` returning a task-scoped URL and token for one mandate, reusing the live
service's MCP task code with the owner's mandate instead of the fixed one. (b) only with a Router-side design for
exposing the Verifier.

## 6. Runs of 2026-12-04

Record: `evidence/requester-agent-20261204.json`. Claude Code (headless, only these tools) as the requester created a
mandate (ETH and SOL snapshots, 0.012 per call, 0.03 total, 3 calls), hired a `claude-subagent` and then a
`cheating` worker with the same task. Model worker: two paid calls, both verified, four of four quotes matched,
0.022 of 0.03 spent. Cheating worker: a confident answer, no call, nothing spent, none of four quotes matched.

## 7. Review record

Codex CLI (`gpt-6-astra`), one round on commit `ba52f01`: REVISE.

| Finding | Applied |
|---|---|
| must: the aggregate ceiling reset on restart and was per process | Durable record, restored on start, one owner per data directory (3.1) |
| must: an invalid ceiling in the environment silently became the default | Default only when absent; `0` = off; otherwise refuse to start (3.1) |
| must: the result guard did not know payment credentials | Per-call secrets registered; worker text replaced; report checked (3.2) |
| must: documents claimed filesystem isolation that does not exist | Rewritten: same user, file access not isolated, trusted worker code, restricted model interface (2, 3.3, README) |
| must: stopping a worker did not bound its descendants | Process group under the supervisor, escalation, awaited, also on shutdown and signals (3.3) |
| should: worker start and exit failures were ignored | `worker_gone` seam in `serveTask`; prompt end with accounting kept (3.3) |
| should: `--import tsx` resolved from the child's directory | Absolute loader URL from the server (3.3) |
| should: boundary tests missing | Added: restart, dual instance, broken and missing record, malformed ceilings, real child start outside the repository, descendant cleanup, credential echo, fifth hire, queued expiry, Router and API failure |

Second round on `541fa71`: REVISE, six of eight fixed, one must and two should left; all three applied.

| Finding | Applied |
|---|---|
| must: taking over a dead owner's lock could give two servers the directory | No automatic takeover; exclusive creation only; closing removes only the own lock (3.1) |
| should: `create_mandate` still said the worker never sees the amounts | Reworded: the task names the allowed APIs, not the mandate amounts |
| should: no test with a payment header of the real shape | Test with a base64 JSON header whose signature and nonce the worker echoes separately |

Found clean by the review: spending policy per task, argv construction without a shell, exclusion of requester
credentials from the worker's environment, and the stated limits of a verdict.
