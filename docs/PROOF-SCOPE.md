# Proof scope

The short version is in the [README](../README.md#what-a-verified-call-means-and-what-it-does-not).

## What this does and does not prove

This is the one place the claims are stated in full; everything else links here. The points hold in the two
execution modes this section covers, witness-executor and requester-executor, unless a point names one; the
recorded witness-executor runs, and everything the public witness and `/hire` run today, is witness-executor mode. The third
mode, worker-executor, is being built and has its own section in [HOW-IT-WORKS.md](HOW-IT-WORKS.md#worker-executor-mode-being-built). To a requester **who trusts SubEtha's witness**, the record proves:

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
    [its section](HOW-IT-WORKS.md#worker-executor-mode-being-built).
- **A repeatable session (requester-executor)**: a purchase allows one session. If the connection to SubEtha's
  Verifier drops, the requester's machine stops, or a very slow link (around 1 Mbit/s or below) outlasts the payment
  credential after the session was requested, the call is paid, not verified and not refunded. A machine whose
  stopped call left processes that could not be confirmed gone buys nothing further, runs no session of a purchase
  already paid and makes no proof until a person resolves it.
- **zUSDC inbound** (paying the witness Router in test zUSDC instead of test USDC): the requester side is built in
  this repository (`poc setup --inbound zusdc`, the zUSDC pin, the payment records) and offered only under restricted
  acceptance; it is not offered on the public demonstration host. In one local session on 2026-12-06 three purchases
  were paid in test zUSDC on testnets: one Router-only private purchase and two toolkit hires in worker-executor mode
  ([record](live-run-20261206.md)). Each order gets its own receiving address prepared by the SubEtha Coordinator, so
  the Router's receipts do not collect at one public address; the payer address, the recipient address, the amount,
  the token, the transaction and the time stay public on chain; the Coordinator sees the payment authorization and the
  order; the Router knows the destination and the price. There is no pinned recipient: the requester compares the
  per-order recipient with the witness Router's quote only, bounded by the mandate (USDC keeps its pinned recipient),
  and the check of that recipient through the Coordinator is not built, so a malicious or compromised Router could
  direct those payments elsewhere, up to the mandate's total. Before
  that session every Proof of Call payment recorded in this repository was in test USDC. Earlier zUSDC payments
  recorded here were separate Router handover checks on 2026-12-04, outside the Proof of Call flow
  ([evidence/README.md](../evidence/README.md)).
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
- **Isolation of a local worker**: in the local flow ([`agents/requester-mcp/`](../agents/requester-mcp/README.md)) a
  subagent is a separate process without the requester's secrets, but the same operating-system user.
- **A standard**: the hire protocol (`subetha-hire/1`) is this project's own; ENSIP-26 only says where an agent is.
  Testnets only.

Where the same points travel: `/hire` prints them as `disclosures`; the toolkit README has a shorter trust statement;
each verdict carries `nonClaims` (witness calls add the witness points, hire verdicts the ENS signature scope and, on
`/hire`, the common operator; local-flow verdicts keep their earlier list; the two recorded `/hire` answers predate
these lines and state the same points in their `disclosures`).
