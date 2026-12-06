# How it works

The short version is in the [README](../README.md#how-it-works).

## Words used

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
  ([stages](STATUS.md#status-of-each-piece)). **worker-executor**: the hired worker's own host; built in this repository
  (with the toolkit option), two toolkit hires in one local session on testnets on 2026-12-06
  ([record](live-run-20261206.md)),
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

Details: [docs/ARCHITECTURE.md](ARCHITECTURE.md); requirements, design and tasks in
[specs/witness-requirements.md](../specs/witness-requirements.md), [specs/witness-design.md](../specs/witness-design.md),
[specs/witness-tasks.md](../specs/witness-tasks.md). The requester-executor mode, in which the requester's own machine
runs the session and the proof (built; not enabled on the public witness): [docs/ARCHITECTURE.md](ARCHITECTURE.md)
section "Requester-executor mode" and
[specs/requester-executor-requirements.md](../specs/requester-executor-requirements.md),
[specs/requester-executor-design.md](../specs/requester-executor-design.md),
[specs/requester-executor-tasks.md](../specs/requester-executor-tasks.md). The worker-executor mode (being built; available on
the preview host, not deployed on the main public demo): [its section below](#worker-executor-mode-being-built), [docs/ARCHITECTURE.md](ARCHITECTURE.md)
section "Worker-executor mode" and [specs/worker-executor-requirements.md](../specs/worker-executor-requirements.md),
[specs/worker-executor-design.md](../specs/worker-executor-design.md),
[specs/worker-executor-tasks.md](../specs/worker-executor-tasks.md).

### Sub-workers (variant D)

"Variant D" is the specs' name for this design: a hired worker may ask your requester to hire one sub-worker.

> **Run for real on 2026-12-04 (UTC).** `research.subetha-agents.eth` hired `worker-01.subetha-agents.eth` from
> `poc serve` on the project owner's own Mac, after the agent that started the hire (the "commander") had exited. The sub-worker's call was verified at the public witness, all
> four signatures check, and `poc audit` found 0 disagreements:
> [evidence/delegated-d-real-20261204T214337Z.md](../evidence/delegated-d-real-20261204T214337Z.md).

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
  ([specs/requester-quarantine-resolve.md](../specs/requester-quarantine-resolve.md)) and not built yet. While anything
  stays blocked, a call already paid can pass its deadlines and end paid and not verified. Nothing of this was run
  on Linux, and a real reboot was not tested
  ([specs/requester-crash-recovery.md](../specs/requester-crash-recovery.md)).
- Future work, not built:
  - Worker-generated per-order keys with a sealed envelope to the requester, so a worker can read its own results.
  - ERC-7710 delegation, so a spending authority can be delegated on chain instead of every payment being signed by `poc serve`.

`/hire` has a nested option. It is a deployment switch (`HIRE_DELEGATED_ENABLED=1`) and it is **switched on on the public
demo** (<https://demo.subethalabs.com/hire>): tick "Nested hire" before hiring. The page then shows the tree of the
hire, the sub-worker's ENS snapshot and calls, the budget used against each cap, refused hires, and the worker's
claims that cite sub-worker calls. Spec: [specs/delegated-d.md](../specs/delegated-d.md).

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
([record](live-run-20261206.md)). Not done yet: the local real-binary test (WE2), the formal timing task
(WX2b), the body-privacy experiment (WX-4), and the staged rollout. The preview runs on arm64 Linux; the main public
witness and the released toolkit do not offer this mode. A witness running this code can switch the mode on only at `restricted` (for named payers); the public stage
(`WITNESS_WORKER_EXECUTOR=1`) is refused at start while the body-privacy state below is not "demonstrated".

**Who sees what, as designed** ([requirements](../specs/worker-executor-requirements.md), section 2):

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
only from the recorded result of experiment WX-4. Every such sentence in the README, in `docs/` and in the toolkit README sits in a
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
described in [docs/live-run-20261206.md](live-run-20261206.md), not in an evidence record; SubEtha's
operator also operated the worker in those runs, so the label above applies to them.
