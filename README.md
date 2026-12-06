# SubEtha Proof of Call

*Receipts for paid API calls.*

## Your agent says it checked. Did it?

**Your agent hires another agent — found by its ENS name — gives it a budget and the paid APIs it may use, and
afterwards audits its own record: which calls it paid, which SubEtha's zkTLS witness saw, which quoted values match
those responses.**

A call is **verified** when the API the requester named was called with the payment credential issued for that
purchase, inside a TLS session that SubEtha's servers ran and observed (SubEtha is the "witness"; the technique is
zkTLS), the API answered 200, and the requester decrypted the response with its own key. **SubEtha is the only
witness**, so a verified call is a statement to someone who trusts SubEtha, not a trustless or portable proof. Whether
the agent's answer is right is not checked.

Built for ETHGlobal **Agentic Markets** (Continuity track: it builds on pre-existing, disclosed work). Testnets only:
Base Sepolia for payments, Sepolia for ENS.

## Try it (for judges)

Three ways to try it, from least effort to most, followed by a preview of the newest mode. Everything runs on
testnets; nothing uses real money.

1. **Browser, no install, no wallet: <https://demo.subethalabs.com/hire>.** Keep the name
   `research.subetha-agents.eth`, pick the APIs and press hire (tick "Nested hire" to see the worker hire a
   sub-worker). In about 35 seconds it shows the ENS lookup at a pinned block, each paid and witnessed call with its
   Base Sepolia transactions, the signed answer and the VERIFIED badge. SubEtha's sponsored requester pays with test
   USDC (witness-executor mode). Limits, published by `GET https://demo.subethalabs.com/api/hire`: 3 hires per IP an
   hour and 6 a day, 10 an hour for everyone together. **If a limit stops you**, open one of the recent live hires
   the page lists, for example a nested hire
   (<https://demo.subethalabs.com/hire/39ca7ae45f03e9a002da51f1>) or a plain hire with its no-call contrast
   (<https://demo.subethalabs.com/hire/155cf60c4d34e70a4af7dfa7>).
   **Read a recorded run**: [evidence/witness-hire-20261204T1801Z.md](evidence/witness-hire-20261204T1801Z.md) — two
   hires on the public `/hire` page: each paid call verified, 6 of 6 and 3 of 3 quotes matched (the no-call contrast
   with the same answer: 0 of 6, 0 of 3), transactions linked. What it proves and does not:
   [below](#what-this-does-and-does-not-prove).
2. **Your own agent as the worker, no wallet:**
   `claude mcp add --transport http proof-of-call https://demo.subethalabs.com/mcp`, then ask your agent to use the
   proof-of-call tools (a tested prompt and the tool list are in <https://demo.subethalabs.com/llms.txt>). Your agent
   picks the paid APIs and submits its answer; the service plays the requester, pays from SubEtha's test funds, has
   each call witnessed with zkTLS, and shows which of your agent's quotes match the responses and that an API outside
   the mandate is refused before payment. Limits (from that file): at most 3 paid calls a task, 2 open tasks, 6 paid
   runs or tasks an hour and 20 a day per address, 40 paid an hour for everyone, and none once the day's test budget
   is used. **If a limit stops you**, the tool reports the reason; meanwhile the pinned records at
   <https://demo.subethalabs.com/showcase> need nothing.
3. **Your own agent as the requester; your key pays, your machine verifies:** `@subetha/proof-of-call@0.1.2` from npm
   (the `poc` command), on macOS arm64 or Linux arm64 (glibc) with Node.js 22 or later. You need a 134 MB SRS download
   (`poc fetch-srs`), Base Sepolia test USDC from Circle's faucet, and the public Router token printed under
   ["Use the public witness"](#use-the-public-witness); then `claude mcp add subetha-requester -- poc mcp`. Steps:
   [packages/toolkit/README.md](packages/toolkit/README.md) and ["Run it yourself"](#run-it-yourself). It shows the
   whole hire from your side, with every proof checked and every response decrypted on your machine, and `poc audit`
   re-checking them from your own files. **If your platform is not supported**, read the recorded run
   [evidence/witness-t7-20261204T174746Z.md](evidence/witness-t7-20261204T174746Z.md) — a laptop running `poc` hired
   `research.subetha-agents.eth` through the public witness: 2 of 2 paid calls verified, 5 of 5 quotes matched.
4. **Preview, in a browser: the hired worker makes the paid call itself and proves it:
   <https://preview.subethalabs.com>** (worker-executor mode, paid in test zUSDC; new in the last day of the
   hackathon). Press "Hire the worker": one fixed, real testnet run in which the requester hires
   `preview-worker.subetha-agents.eth`, pays the SubEtha Router 0.011 test zUSDC, hands the Router's signed payment to
   the worker, and the worker makes the call to the API under SubEtha's zkTLS Verifier and returns the proof. In
   about 35 seconds the page shows the verdict, the audit (proof verified by the binary, the call attributed to the
   worker) and the transactions on Base Sepolia. Limits, shown on the page: one run at a time, 6 an hour and 12 a day
   per visitor, 8 an hour and 40 a day in total, 60 over the life of the preview. **If a limit stops you**, the
   page lists the recent runs with their outcomes. It is a preview on one separate host (set up on 2026-12-06 with the
   development launcher in `live/dev-local/`, with the witness containment check replaced by an always-passing check, not through the staged rollout of `live/DEPLOY.md`): SubEtha operates every
   party there, and the requester, the Router, the witness and the worker run as separate processes on that one
   machine. The first real runs of this mode, on one Mac the same day, are recorded in
   [docs/live-run-20261206.md](docs/live-run-20261206.md); the submission's demo video shows one of those hires.
   Neither this mode nor zUSDC is in the main public demo (paths 1 and 2) or in toolkit 0.1.2 (path 3). Its section:
   [Worker-executor mode](#worker-executor-mode-being-built).

**Which worker is an AI agent:** `research.subetha-agents.eth` is an LLM agent (Anthropic Claude through the API);
the sub-worker of a nested hire, `worker-01.subetha-agents.eth`, is a deterministic script with no model. This is
the operator's statement (SubEtha runs both): a requester cannot check which program runs behind a worker's
endpoint. Which recorded hires ran which: [Status of each piece](#status-of-each-piece). The `/hire` page also lists
the agents found on chain under `subetha-agents.eth`. The earlier demo pages stay live: `/` (two workers, same answer,
different evidence), `/run` (a fresh single call) and `/mcp` (path 2 above), with the plain-text guide for AI
assistants at <https://demo.subethalabs.com/llms.txt>. Path 3 runs `poc setup` against the public witness
<https://witness.subethalabs.com>.

Words used below:

- **Mandate**: what the requester allows for one hire: which paid APIs, a cap per call, a total cap, a number of
  calls, an expiry.
- **Router**: SubEtha's payment service. The requester pays it, and it issues the one payment **credential** (a
  signed x402 payment) that the API accepts, paid from the Router's own balance.
- **Executor**: the program on SubEtha's server that makes the TLS call to the API with that credential.
- **Verifier**: a second SubEtha program that takes part in that TLS session and attests which API was called, with
  which credential, and that it answered 200. <!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence -->
  The technique is zkTLS.
- **Witness**: the Router, the executor and the Verifier together, all run by SubEtha.
- **Execution mode**: who runs the TLS session and the proof of a paid call. **witness-executor**: SubEtha's
  executor on the witness host (the only mode the public witness runs, and the mode of `/hire`).
  **requester-executor**: the requester's own machine, through a relay on the witness host to the Verifier (the
  Verifier "front"); built in this repository, not enabled on the public witness and not in a released toolkit
  ([stages](#status-of-each-piece)). **worker-executor**: the hired worker's own host; built in this repository
  (with the toolkit option), two toolkit hires in one local session on testnets on 2026-12-06
  ([record](docs/live-run-20261206.md)),
  available on the preview host only and in no released toolkit ([its section](#worker-executor-mode-being-built)).
- **Continuity track**: ETHGlobal's track for projects that build on earlier, disclosed work.

## How it fits together

```
 requester R (anywhere)            SubEtha witness S (witness.subethalabs.com)        worker W (anywhere)
 ┌───────────────────────┐         ┌──────────────────────────────────────┐          ┌─────────────────────┐
 │ your agent + poc mcp  │  HTTPS  │ SubEtha Router  (quotes, payments)    │          │ MCP worker service  │
 │ mandate, policy check │────────▶│ execution gateway + TLS executor      │          │ found by ENS name   │
 │ own key, own ledger   │         │ zkTLS Verifier (loopback)             │          │ signs with the key  │
 │ verifies + decrypts   │         │        │ TLS session (proxy mode)     │          │ its name resolves to│
 └──────┬────────────────┘         └────────┼─────────────────────────────┘          └─────────▲───────────┘
        │ Sepolia: ENS records at a pinned block       ▼                                        │
        │                                     paid API (x402)                                   │
        └──────────── MCP over HTTPS, started by R: accept, next call, verified result, signed answer ┘
```

R resolves W's ENS name, and W must sign its acceptance with the address that name resolved to before anything is
paid. W only names which permitted API it wants next. R checks the Router's quote against its mandate (the budget
and the list of permitted APIs R set for this hire), reserves the amount in its own ledger, signs the payment with
its own key, and asks S to run that one purchase. S's executor runs the TLS session under S's Verifier (in "proxy
mode": S connects to the API and relays the encrypted traffic, so S's network path to the API is trusted too) and
returns an encrypted proof bundle; R verifies the proof, decrypts its own copy,
hands W the verified response, and finally checks W's signed answer and each value it quotes. **W never receives R's
funding or decryption keys, a payment credential or a Verifier address; W's own
account of what it did is not an input to R's record.** (This is witness-executor mode, and holds for
requester-executor mode too. In worker-executor mode, which is being built, W receives the single-use payment
credential of each call it runs: [Worker-executor mode](#worker-executor-mode-being-built).)

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); requirements, design and tasks in
[specs/witness-requirements.md](specs/witness-requirements.md), [specs/witness-design.md](specs/witness-design.md),
[specs/witness-tasks.md](specs/witness-tasks.md). The requester-executor mode, in which the requester's own machine
runs the session and the proof (built; not enabled on the public witness): [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
section "Requester-executor mode" and
[specs/requester-executor-requirements.md](specs/requester-executor-requirements.md),
[specs/requester-executor-design.md](specs/requester-executor-design.md),
[specs/requester-executor-tasks.md](specs/requester-executor-tasks.md). The worker-executor mode (being built; available on
the preview host, not deployed on the main public demo): [its section below](#worker-executor-mode-being-built), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
section "Worker-executor mode" and [specs/worker-executor-requirements.md](specs/worker-executor-requirements.md),
[specs/worker-executor-design.md](specs/worker-executor-design.md),
[specs/worker-executor-tasks.md](specs/worker-executor-tasks.md).

### Sub-workers (variant D)

"Variant D" is the specs' name for this design: a hired worker may ask your requester to hire one sub-worker.

> **Run for real on 2026-12-04 (UTC).** `research.subetha-agents.eth` hired `worker-01.subetha-agents.eth` from
> `poc serve` on the project owner's own Mac, after the agent that started the hire (the "commander") had exited. The sub-worker's call was verified at the public witness, all
> four signatures check, and `poc audit` found 0 disagreements:
> [evidence/delegated-d-real-20261204T214337Z.md](evidence/delegated-d-real-20261204T214337Z.md).

- **`poc serve` is your requester, running on your own machine.** It is an always-on program, not an LLM: it checks
  each worker request against the mandate you gave it and signs the payment with your key. You can close your agent's
  (the commander's) session; `poc serve` keeps working. In the recorded run it ran on the project owner's own Mac.
- **A worker can ask for a sub-worker.** The hired worker (`research.subetha-agents.eth`) may ask your requester to hire
  one sub-worker found by its ENS name from a configured list (`worker-01.subetha-agents.eth`). The requester resolves
  it at a pinned block, hires it with a budget carved out of the worker's, and runs and pays the sub-worker's calls
  itself, exactly like the worker's own.
- **The whole budget tree is checked before every signature.** Each payment is checked against the sub-worker's
  budget and every ancestor's (per-call cap, remaining total, call count, expiry) and durably recorded before your
  key signs.
- **Non-custodial; no delegated spending.** SubEtha holds no prepaid balance. Nothing a worker or sub-worker holds can
  spend: they hold no funding key and no redeemable spending authorization; your requester signs every payment.
- **One child level.** A sub-worker cannot hire. Its signed answer is attribution, not verification: only the calls
  your requester verified back a claim, including the worker's claims that cite a sub-worker's call.
- Limits: new paid calls stop when `poc serve` stops (the machine must stay on); the budget does not protect against
  compromise of its funding key; workers can spend an authorized budget on useless calls or sub-hires.
- Recovery after a crash is not unattended in every case. A `poc serve` stopped with SIGTERM or SIGINT resumes its
  unfinished tasks when it starts again. One that is killed or crashes now also recovers on the next start without
  a person removing anything, for the requester's four locks (the data directory's, the hire's, the planner's and
  a call's decision lock): a lock whose owner process no longer exists, or that was written before the last boot,
  is taken over, and the work resumes from its records through the unchanged resume rules (no purchase repeated,
  no counter reset, no deadline extended). Still blocked by design, so that a person must act: a lock whose owner
  is still running; an owner whose pid now belongs to another process (on macOS and on Linux); an owner that has
  exited but not yet been reaped (a zombie); an owner that cannot be identified (also one in another container or
  on another machine); and a lock file in the old format left by an earlier build. For a running owner the person
  uses that requester or stops it; otherwise the person makes sure no requester runs on the data directory, removes
  that lock by hand and starts again. A home quarantined because a
  process of an earlier run could not be confirmed stopped (`cleanup_unconfirmed`) also still needs a person: its
  resolver command is specified
  ([specs/requester-quarantine-resolve.md](specs/requester-quarantine-resolve.md)) and not built yet. While anything
  stays blocked, a call already paid can pass its deadlines and end paid and not verified. Nothing of this was run
  on Linux, and a real reboot was not tested
  ([specs/requester-crash-recovery.md](specs/requester-crash-recovery.md)).
- Future work, not built:
  - Worker-generated per-order keys with a sealed envelope to the requester, so a worker can read its own results.
  - ERC-7710 delegation, so a spending authority can be delegated on chain instead of every payment being signed by `poc serve`.

`/hire` has a nested option. It is a deployment switch (`HIRE_DELEGATED_ENABLED=1`) and it is **switched on on the public
demo** (<https://demo.subethalabs.com/hire>): tick "Nested hire" before hiring. The page then shows the tree of the
hire, the sub-worker's ENS snapshot and calls, the budget used against each cap, refused hires, and the worker's
claims that cite sub-worker calls. Spec: [specs/delegated-d.md](specs/delegated-d.md).

## What this does and does not prove

This is the one place the claims are stated in full; everything else links here. The points hold in the two
execution modes this section covers, witness-executor and requester-executor, unless a point names one; the
recorded witness-executor runs, and everything the public witness and `/hire` run today, is witness-executor mode. The third
mode, worker-executor, is being built and has its own section below. To a requester **who trusts SubEtha's witness**, the record proves:

- **A verified call**: the mandated API (host, path, method) was called with the upstream payment credential issued for
  this purchase, in a TLS session its Verifier witnessed and that SubEtha's executor ran (witness-executor) or the
  requester's own machine ran (requester-executor); it answered 200; the requester verified the proof and decrypted
  the response with its own key.
- **A matched quote**: the quoted value is a whole value of a verified response's JSON, and the claim's text contains
  it. Not how the answer was produced.
- **The paid-call history**: every call the requester reserved budget for, from its own ledger (including calls the
  worker leaves out), each not signed, signed with the outcome uncertain, or paid, and verified or not. A call outside
  the mandate is refused before anything is signed.
- **The ENS signature**: only that *the key this name resolved to when hired accepted this task and signed this answer*.

It does **not** prove:

- **Privacy from SubEtha**, by execution mode. In both modes SubEtha's Verifier sees the full request (with the
  payment header SubEtha's Router issued), the status line and the receipt header, and the request with that header
  stays on the witness host; SubEtha also knows the payer, the amounts, the API, the sizes and the timing; the
  provider sees SubEtha's address, not the requester's.
  - **witness-executor** (the public witness and `/hire`): SubEtha's executor runs the TLS client and **sees the
    request and response in plaintext**. The requester decrypting its own copy hides nothing from SubEtha. Removing
    plaintext after each run is an operational control.
  - **requester-executor** (built; not enabled on the public witness): the requester runs the TLS session and the
    proof on its own machine and SubEtha's executor is not used.
    <!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence -->
    SubEtha also learns the network address the requester connects from.
    Afterwards the requester supplies the response to the worker it hired; whoever operates that worker or the
    provider learns it, and that is SubEtha when SubEtha operates either (it operates the demonstration workers). The
    claim still trusts SubEtha and its network path to the provider.
  - **worker-executor** (being built; runs on the preview host only, not on the main public demo): the hired worker reads the response; see
    [its section](#worker-executor-mode-being-built).
- **A repeatable session (requester-executor)**: a purchase allows one session. If the connection to SubEtha's
  Verifier drops, the requester's machine stops, or a very slow link (around 1 Mbit/s or below) outlasts the payment
  credential after the session was requested, the call is paid, not verified and not refunded. A machine whose
  stopped call left processes that could not be confirmed gone buys nothing further, runs no session of a purchase
  already paid and makes no proof until a person resolves it.
- **zUSDC inbound** (paying the witness Router in test zUSDC instead of test USDC): the requester side is built in
  this repository (`poc setup --inbound zusdc`, the zUSDC pin, the payment records) and offered only under restricted
  acceptance; it is not offered on the public demonstration host. In one local session on 2026-12-06 three purchases
  were paid in test zUSDC on testnets: one Router-only private purchase and two toolkit hires in worker-executor mode
  ([record](docs/live-run-20261206.md)). Each order gets its own receiving address prepared by the SubEtha Coordinator, so
  the Router's receipts do not collect at one public address; the payer address, the recipient address, the amount,
  the token, the transaction and the time stay public on chain; the Coordinator sees the payment authorization and the
  order; the Router knows the destination and the price. There is no pinned recipient: the requester compares the
  per-order recipient with the witness Router's quote only, bounded by the mandate (USDC keeps its pinned recipient),
  and the check of that recipient through the Coordinator is not built, so a malicious or compromised Router could
  direct those payments elsewhere, up to the mandate's total. Before
  that session every Proof of Call payment recorded in this repository was in test USDC. Earlier zUSDC payments
  recorded here were separate Router handover checks on 2026-12-04, outside the Proof of Call flow
  ([evidence/README.md](evidence/README.md)).
- **Anything to someone who does not trust SubEtha**: SubEtha is the witness, and in proxy mode its provider-facing
  network path is trusted too. Not a portable or trustless proof.
- **Who the worker is**: not a person or organization, not who owns the name, not who ran the TLS session, not that the
  answer is correct. Showing the saved resolution to a third party later needs historical resolution.
- **That the answer is right**: a sentence without a matched quote is not checked; a real value can sit in a false
  sentence. The worker can waste the budget on permitted calls, use other sources or not finish; it cannot raise the
  mandate, sign payments, alter the ledger or suppress evidence the witness returned.
- **Independent parties on the demo**: SubEtha runs the witness (Router, executor, Verifier), the names and the
  demonstration workers `research.subetha-agents.eth` and `worker-01.subetha-agents.eth`, and on `/hire` the
  sponsored requester.
- **What runs behind a worker's name**: that `research.subetha-agents.eth` is an LLM agent and
  `worker-01.subetha-agents.eth` a script is the operator's statement. The requester sees a worker's signatures and
  the calls it paid for and verified, not the program behind the endpoint. `/hire` shows the statement on each hire
  as `worker.operatorNote`, labelled as declared by the operator and not verified by the requester.
- **Refunds, a single execution, finality**: a paid call can end without a proof (failure, restart, deadline); it is recorded
  as not verified and not refunded. One session per purchase is SubEtha's operational promise. Chain finality is not
  checked.
- **Isolation of a local worker**: in the local flow ([`agents/requester-mcp/`](agents/requester-mcp/README.md)) a
  subagent is a separate process without the requester's secrets, but the same operating-system user.
- **A standard**: the hire protocol (`subetha-hire/1`) is this project's own; ENSIP-26 only says where an agent is.
  Testnets only.

Where the same points travel: `/hire` prints them as `disclosures`; the toolkit README has a shorter trust statement;
each verdict carries `nonClaims` (witness calls add the witness points, hire verdicts the ENS signature scope and, on
`/hire`, the common operator; local-flow verdicts keep their earlier list; the two recorded `/hire` answers predate
these lines and state the same points in their `disclosures`).

## Worker-executor mode (being built)

The third execution mode: **the worker you hire runs the TLS session and the proof on its own host**, under an
execution grant the requester registers with the witness. SubEtha's executor is not used and the requester's machine
does not run the call. The requester still quotes, checks the mandate, reserves, signs and pays exactly as in the
other modes, and accepts a call only after it has verified the proof and decrypted the response itself.

**Where it stands.** Built in this repository and passing automated tests (on test doubles and local processes): the
protocol's formats and texts, the witness's grant registration and grantee sessions, the worker service's executor,
the requester's transport, verification, attribution and audit, the hire flow, the toolkit option
(`poc setup --mode worker-executor --acknowledge-worker-executor [--acceptance]`) and the integration tests on
doubles. Run for real in one local session on 2026-12-06: two toolkit hires on testnets, paid in test zUSDC, with
every party on one Mac and the witness started by a development launcher, each with its call verified and the worker
attributed
([record](docs/live-run-20261206.md)). Not done yet: the local real-binary test (WE2), the formal timing task
(WX2b), the body-privacy experiment (WX-4), and the staged rollout. The preview runs on arm64 Linux; the main public
witness and the released toolkit do not offer this mode. A witness running this code can switch the mode on only at `restricted` (for named payers); the public stage
(`WITNESS_WORKER_EXECUTOR=1`) is refused at start while the body-privacy state below is not "demonstrated".

**Who sees what, as designed** ([requirements](specs/worker-executor-requirements.md), section 2):

- **The worker** receives, for each call it runs, the final order with the single-use payment credential, and reads
  the response in plaintext before the requester does. Whoever operates the worker, and its model provider if it
  uses one, can see the response. When SubEtha operates the worker (as it operates the demonstration workers of the
  other modes), SubEtha sees the response as the worker.
- **SubEtha's Verifier** sees the request, including the payment header SubEtha's Router issued, the status line and
  the receipt header, and the request stays on the witness host.
  <!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence -->
  The provider sees SubEtha's address; the claim trusts SubEtha and its network path to the provider.
- **The witness records which key attached each session**: for each purchase, which key's signed request it
  authenticated under the grant and connected to the purchase's Verifier. The proof itself does not identify the
  worker.
- **Two results per call.** *Verified*: as in the other modes. *Worker attributed*, only for a verified call: the
  grant, the witness's session record and the worker's signed statement naming the proof all agree. A verified call
  without all three is recorded as "verified; worker not attributed" with the missing evidence, and nothing is said
  about who ran it.
- **What the worker can do**: fail to make the call, use the credential outside the verified session, or keep the
  proof. Each such call is paid and not verified, costs at most that call's price, and nothing is refunded; over a
  task that can add up to the mandate's whole remaining budget. A session is never repeated.

**Texts that follow the body-privacy state.** What may be said about body privacy, in this mode and in
requester-executor mode, is chosen by one constant of the release (`BODY_PRIVACY_STATE`; today "inconclusive"), set
only from the recorded result of experiment WX-4. Every such sentence in this README, in `docs/` and in the toolkit README sits in a
generated region (an HTML comment pair `body-privacy:<id>`) and is written by
`node scripts/sync-body-privacy-texts.mjs` from the protocol's functions; `--check` only compares. The description of
the mode that a witness running this code publishes in `GET /v1/witness` (`disclosures.workerExecutor`), as generated:
"<!-- body-privacy:witness-disclosure -->In worker-executor mode the hired worker runs the TLS client and the proof on its own host under a grant the requester registered here. For each purchase this witness records which key's request it authenticated under the grant and connected to the Verifier. The request, including the payment header this witness's Router issued, is visible to the witness. Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated. Whoever operates the worker sees the response.<!-- /body-privacy:witness-disclosure -->"

**Run labels.** Every cited run of this mode whose worker SubEtha operates will carry this label:
"<!-- body-privacy:run-label-subetha -->SubEtha operated the worker in this run and therefore saw the response as the worker; the run shows the mechanism, not that SubEtha did not see the response.<!-- /body-privacy:run-label-subetha -->" A run with a worker that someone
else operates names that operator. Each evidence file of this mode declares whether it records a run or an
experiment; a run record states the body-privacy state at the time of the run and keeps that state's label, and every
citation of the run carries the same label. Evidence files are not rewritten when the state changes. No evidence record of a run of
this mode exists yet (the two experiment records, WX-1 and WX-2a, are not runs). The local runs of 2026-12-06 are
described in [docs/live-run-20261206.md](docs/live-run-20261206.md), not in an evidence record; SubEtha's
operator also operated the worker in those runs, so the label above applies to them.

## Check it yourself

What an outsider can check from a hire's public page alone: the worker's signatures (and each sub-worker's), the ENS
records at the pinned block, the two payment transactions of each paid call on the explorer, and that the published
response hash (`responseSha256`) is the same every time the hire is read. What stays the requester's word: each call's
verified verdict and the quote matches, because the response body and the proof bundle are not published. A requester
running the toolkit checks those itself, and `poc audit` re-checks them from its own files.

- **Signatures**: every `GET /api/hire/<id>` carries `hire.signedTexts` (the exact acceptance and answer texts the worker
  signed, the raw signatures, the expected signer) and `independentCheck` with filled-in `cast wallet verify` and viem
  one-liners, for the worker and, in a nested hire, for each sub-worker (`independentCheck.subWorkers[]`). The `/hire`
  page shows them under "Check the signatures yourself".
- **ENS records**: read them through the Universal Resolver's `resolve()`, not through this service. Set `SEPOLIA_RPC`
  first (without it `cast` fails with an obscure error):

  ```sh
  export SEPOLIA_RPC=https://ethereum-sepolia-rpc.publicnode.com   # or your own Sepolia RPC
  cast abi-decode "f()(address)" $(cast call --rpc-url "$SEPOLIA_RPC" 0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe "resolve(bytes,bytes)(bytes,address)" 0x0872657365617263680e737562657468612d6167656e74730365746800 $(cast calldata "addr(bytes32)" $(cast namehash research.subetha-agents.eth)) | head -1)
  ```

  Calling `text()` / `addr()` directly on the name's ENSv2 `PermissionedResolver` reverts: it keys records by the
  DNS-encoded name and answers only through `resolve()` (ENSIP-10).
- **Which agents exist**: `/hire` lists the subnames found on chain under `subetha-agents.eth` (`GET
  /api/hire/directory`): the parent's ENSv2 subregistry is found from the RootRegistry and its `LabelRegistered`
  events are read, so a new subname appears without a code change (at most 25 listed, newest registrations first).
  Each is resolved; only sponsored names can be hired there, the others are shown as not sponsored.
- **Past hires**: `GET /api/hires` lists the latest hires with their pages. Its counts are for the whole hire (a
  nested hire's sub-worker calls included; the hired worker's own calls are under `result.own`).

## FAQ

**Does my agent's model approve every payment?** No. You authorize a mandate once. Requester software checks and signs
each call automatically; the commander LLM does not approve each payment. The requester service must remain online.

**Can a worker hire a sub-worker?** Yes: through `poc serve`, your always-on requester, one level deep, every
payment checked against the whole budget tree and signed by your requester (see "Sub-workers (variant D)" above).

**What comes next?** Worker-generated per-order keys with a sealed envelope, and ERC-7710 delegation. Not built; after
the hackathon.

## What existed before the hackathon and what is new

ETHGlobal requires pre-existing work to be disclosed. The full statement, with commit references, is in
[docs/HACKATHON.md](docs/HACKATHON.md).

| Part | Status |
|---|---|
| SubEtha Router (cross-rail payments for agents over x402 and MPP), including its zkTLS "private purchase" and Verifier | Pre-existing, open source (MIT, public repository) |
| zkTLS `delivery` binary (TLS session under a Verifier, proofs, decryption) | Pre-existing (private research repository, commit `2e51fbb`, 2026-10-26). **Its source was made public during the event, unchanged except layout and build files (local paths removed from the compiled circuits, bytecode identical)** in the Router repository's `zktls/` (Router pull request #236, merged) so anyone can build it |
| SubEtha protocol (Coordinator, settle facilitator, zUSDC) | Pre-existing, private repository |
| **This repository's own code** (everything except the vendored Router client in `packages/router-client`, which is pre-existing MIT code from the Router copied with attribution): the mandate, policy check, task-bound order id, ledger and verdicts; agent mode and quote matching; the witness gateway and TLS executor runner; the hireable worker service and its ENS identity; the requester toolkit `poc`; the `/hire` page and the rest of the live demo; reports, evidence and specs | **New, built during the hackathon** |
| Router changes: the credential handover entry (#232–#234) and the witness facts read with the recorded payer (#235) | **New during the hackathon**, merged into the Router's `main` |
| ENS names `subetha-agents.eth` and `research.subetha-agents.eth` (Sepolia, ENSv2) | **Registered during the hackathon**: [specs/ens-registration.md](specs/ens-registration.md) |
| ENS subname `worker-01.subetha-agents.eth` (Sepolia, ENSv2; the sub-worker of a nested hire) | **Registered during the hackathon**: [specs/ens-registration.md](specs/ens-registration.md#worker-01subetha-agentseth-the-sub-worker) (the two transactions, the records, the resolution check). Address record `0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609` (its signing key), `agent-endpoint[mcp]` `https://witness.subethalabs.com/worker-01/mcp`, `agent-endpoint[web]` `https://demo.subethalabs.com/hire`, `agent-context` "SubEtha sub-worker agent. Hired by other agents through SubEtha Proof of Call; signs results with the ETH address record of this name. protocol: subetha-hire/1". [ENS app](https://sepolia.app.ens.domains/worker-01.subetha-agents.eth), [address on Etherscan](https://sepolia.etherscan.io/address/0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609). The records can be read from chain with the one-liners <https://demo.subethalabs.com/hire> prints for each name in its directory |

The toolkit carries a copy of the MIT parts of the Router's client code it needs ([`packages/router-client`](packages/router-client/README.md)),
with the licence and the source commit. The `delivery` binary is not inside the toolkit package: npm installs it beside it from a
prebuilt package (`@subetha/zktls-delivery-darwin-arm64` or `-linux-arm64`, sha256 pinned in the toolkit), or you build
it from the public `zktls/` source.

## Status of each piece

| Piece | State |
|---|---|
| Witness (gateway, executor, Router with facts read) | Live at <https://witness.subethalabs.com> (`GET /v1/witness` shows its identity, catalogue, limits and disclosures) |
| Remote ENS hire with the toolkit | Run for real from a laptop through the public witness: 2 of 2 calls verified ([evidence](evidence/witness-t7-20261204T174746Z.md)). The worker ran the LLM (its record names the brain `anthropic-api`) |
| `/hire` (walletless) | Live at <https://demo.subethalabs.com/hire>. More than ten public hires have run there, plain and nested; the page lists the recent ones (`/api/hires`). The evidence files are examples: two plain hires of 2026-12-04 18:01 and 18:03 UTC, each call verified ([evidence](evidence/witness-hire-20261204T1801Z.md)), and one nested hire (row "Sub-workers"). Since 2026-12-05 also: the on-chain agent directory (`/api/hire/directory`), the signed texts with check one-liners |
| Which worker program ran (the operator's statement; a requester cannot check it) | `research.subetha-agents.eth` runs an LLM (Anthropic Claude through the API) since 2026-12-05 00:42 UTC; `worker-01.subetha-agents.eth` is a deterministic script. Recorded hires: the plain hires of 2026-12-04 (18:01, 18:03 and 19:12 UTC) ran the LLM. The nested hires recorded before 2026-12-05 00:42 UTC (the `poc serve` run of 2026-12-04 21:43 UTC and the `/hire` nested hires of 2026-12-05 00:19 and 00:34 UTC) ran `research` with a deterministic program that asks for the sub-hire: no model was involved in them |
| Limits of a verified call | Third-party APIs: GET only; TLS 1.2; response body up to 704 bytes ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), "Evidence") |
| Earlier flows (single call, agent mode, local requester MCP server, `/`, `/run`, `/mcp`) | Run on Base Sepolia on 2026-12-04; see [evidence/](evidence/README.md) and [demo/RELIABILITY.md](demo/RELIABILITY.md) |
| Independent review | Every step reviewed by a second model; indexed in [specs/reviews/README.md](specs/reviews/README.md) |
| Sub-workers (variant D: `poc serve`, nested hire, budget tree) | Run on Base Sepolia on 2026-12-04 (UTC): one real nested hire with the sub-worker's call verified; see [evidence/delegated-d-real-20261204T214337Z.md](evidence/delegated-d-real-20261204T214337Z.md). Both workers ran deterministic programs in the recorded nested hires (row "Which worker program ran"). A real refusal and a real restart in the middle of a sub-worker hire are covered by tests only. A nested hire also ran on the public `/hire` service (through its API) on 2026-12-05 (UTC): [evidence/witness-hire-nested-20261205T0019Z.md](evidence/witness-hire-nested-20261205T0019Z.md) |
| Toolkit on npm | `@subetha/proof-of-call` is on npm (first published 2026-12-05 as 0.1.0) with the prebuilt `delivery` packages for macOS arm64 and Linux arm64. Checked on macOS arm64 from the packed form: install, `poc fetch-srs` (real download), `poc setup`, one hire with its call verified, `poc audit` 0 disagreements. Checked on Linux arm64: install, and `poc setup` finding the packaged binary as the pinned build. Not run on Linux arm64: `poc fetch-srs` and a hire |
| Worker-executor mode (the hired worker runs the session and the proof) | Built in this repository, with the hire flow, the toolkit option and integration tests on doubles; the local real-binary test (WE2) is not built. Run for real in one local session on testnets on 2026-12-06: two toolkit hires paid in test zUSDC with every party on one Mac, each call verified and the worker attributed ([record](docs/live-run-20261206.md)). Available on the preview host; in no released toolkit. Only a restricted stage is possible while body privacy is not demonstrated ([section](#worker-executor-mode-being-built)) |
| Not built | Delegated budgets held at the Router, worker-generated keys with a sealed envelope, ERC-7710 delegation, POST with a private body, a Router-signed portable receipt, paying the worker |

Stages of the requester-executor increment ([specs/requester-executor-requirements.md](specs/requester-executor-requirements.md),
O-5), stated separately for the mode and for zUSDC inbound:

**Stage, requester-executor mode:** implemented; automated tests passed; acceptance A-1 pending; not enabled on the public witness. No released toolkit has it: `@subetha/proof-of-call@0.1.2` on npm runs witness-executor mode only.

**Stage, zUSDC inbound:** not built.

The stage lines follow the execution record of the tasks document alone, where the second zUSDC code task (CZ2,
texts by asset) is not yet recorded. What exists at this commit: the requester side of zUSDC inbound (asset choice
`--inbound zusdc`, the zUSDC pin, the payment records; restricted acceptance only; no pinned recipient; the recipient
check through the Coordinator not built), not offered on the public demonstration host. In one local session on
2026-12-06 three purchases were paid in test zUSDC on testnets: one Router-only private purchase and two toolkit hires
in worker-executor mode ([record](docs/live-run-20261206.md)). Before that session every Proof of Call payment
recorded in this repository was in test USDC. Earlier zUSDC payments recorded here were separate Router handover
checks on 2026-12-04, outside the Proof of Call flow.

## Repository layout

```
packages/protocol/     shared formats (mandate, task, verdicts, witness execution, acceptance and answer texts)
packages/identity/     ENS resolution at a pinned block, signatures, a pinned and guarded HTTPS fetch
packages/toolkit/      the requester toolkit `poc` (setup, mcp, audit)
packages/router-client/ the vendored MIT parts of the Router client (with source commit)
packages/runtime/      small helpers: private files, spawning the lab binary
agents/requester/      agent A: mandate, plan-call, verify, hire orchestrator, audit, ledger, verdicts, reports
agents/requester-mcp/  the requester MCP server (local subagents and ENS hires)
agents/worker/         agent B for the local flow (one call; a model or script choosing among mandated APIs)
agents/worker-service/ the hireable worker service (MCP: accept_task, next_action, supply_result, get_result)
witness/               the execution gateway, store, scheduler and TLS executor runner on the witness host
live/                  the public live demo service (pages including /hire, API, MCP worker endpoint, deployment)
showcase/              pinned recorded runs shown on the landing page
demo/                  preflight, launchers, reliability notes, video material
examples/              a standalone client for the Router's live credential handover entry
docs/                  architecture, hackathon rules and disclosure, AI-tool usage, submission text
evidence/              saved outputs of real runs
specs/                 requirements, designs, tasks and the review records that directed the AI tools
tests/                 unit tests, flow tests with test doubles, browser checks, gated integration test
```

## Run the tests

```sh
npm install
npm run types
npm test
```

`npm test` runs the unit, flow and browser tests. Browser tests run when Chrome exists at the configured macOS path;
otherwise they skip. The integration test additionally skips unless its dependencies are configured:

```sh
export SUBETHA_ROUTER_DIR=<local SubEtha Router checkout, with its dependencies installed>
export SUBETHA_ZKTLS_DELIVERY_BIN=<delivery binary built from the Router's zktls/>
export SUBETHA_ZKTLS_SRS_DAT=<path to bn254_g1.dat>
npm test
```

A skipped test is not a passed test.

## Use the public witness

The public witness is <https://witness.subethalabs.com> (what it is and what it sees: `GET /v1/witness`). Its Router
asks every requester for a principal and a token. For outside requesters there is one shared pair, **published on
purpose**: it is an admission value, not a credential to anyone's funds. Put it in the file `poc setup` takes as
`--router-access-file`:

```json
{"principalId": "witness-public", "token": "57fa61fb6d8b1823bc91edf97782e5781e62fc211c97e63ec9cb6d0a8d2e8ce3"}
```

- Every payment is still signed by your own key with your own Base Sepolia test USDC; this value cannot spend
  anything of yours or of SubEtha's.
- Everyone using it, the public `/hire` page included, shares the witness's limits (how many executions run at once
  and how many requests a minute). Be gentle with it: it is one small machine.
- It may be rotated if it is abused; the current value is always the one in this section.

## Run it yourself

- **The requester toolkit against the public witness**: `npm install -g @subetha/proof-of-call`, then follow
  [packages/toolkit/README.md](packages/toolkit/README.md). The zkTLS `delivery` binary comes with it as a prebuilt
  package for macOS arm64 and Linux arm64 (or build it from its public source, the Router's `zktls/`). Run
  `poc fetch-srs` once (it downloads the SRS file the proofs need, 134 MB, and checks its sha256). You also need a Base
  Sepolia test key in a file, a Sepolia RPC for ENS, and the access values above (section
  ["Use the public witness"](#use-the-public-witness)).
- **The local requester MCP server (subagents on your machine)**: [agents/requester-mcp/README.md](agents/requester-mcp/README.md).
- **The two-terminal walkthrough and the launchers**: [demo/README.md](demo/README.md).
- **The live service and the witness on your own host**: [live/README.md](live/README.md) and [live/DEPLOY.md](live/DEPLOY.md).
- **The Router's live credential handover entry** with a standard x402 client: [examples/handover-client](examples/handover-client).

## AI tools

AI coding tools were used throughout, under the author's direction, with an independent review model checking each
step. Where and how is documented in [docs/AI-USAGE.md](docs/AI-USAGE.md); the specifications, prompts and review records
that directed them are under [specs/](specs/).

## Licence

MIT. See [LICENSE](LICENSE).
