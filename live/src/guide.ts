/**
 * The two guides the service serves: `/llms.txt` (plain text, written for an AI assistant or a person with curl)
 * and `/api` (the same facts as JSON). Both are generated from the configuration, so they never name an API or a
 * limit the service does not have.
 */
import { FEE_NOTE, formatUnits6, RELAYER_NOTE } from "../../agents/requester/src/report.js";
import { BODY_PRIVACY_STATE, bodyPrivacySentence, NON_CLAIMS } from "../../packages/protocol/src/index.js";
import { rateLimitsOf, type LiveConfig } from "./config.js";
import { SEPOLIA_RPC_CHECK } from "./hire-directory.js";
import { paidRunTakes } from "./model.js";

/** The parties' public addresses of this deployment, as lines of text (only what is known is listed). */
export function partiesText(config: Pick<LiveConfig, "parties">): string {
  const parties = config.parties ?? {};
  const lines = [
    parties.requester === undefined ? undefined : `Requester (pays the Router):            ${parties.requester}`,
    parties.routerInbound === undefined ? undefined : `Router's inbound recipient:             ${parties.routerInbound}`,
    parties.routerOutbound === undefined ? undefined : `Router's paying address (pays the API): ${parties.routerOutbound}`,
  ].filter((line): line is string => line !== undefined);
  return lines.length === 0 ? "The addresses of this deployment are not stated by its operator." : lines.join("\n");
}

/** Paid calls one agent task may make (the mandate of every task). */
const TASK_CALLS = 3;
/** One paid call of an agent task, and a whole task of up to three, in words — from the same measurement. */
export function agentTaskTakes(typicalSeconds: number | undefined): string {
  return typicalSeconds === undefined
    ? `one paid call takes ${paidRunTakes(undefined)}; a task of ${TASK_CALLS} calls up to ${TASK_CALLS} times that`
    : `one paid call takes about ${typicalSeconds} seconds on this host (the median of its last few verified calls), so a task of 2 calls about ${2 * typicalSeconds} seconds and one of ${TASK_CALLS} about ${TASK_CALLS * typicalSeconds} seconds, plus any wait in the queue`;
}

/** The pinned showcase records the guides point at (directories of `showcase/`), by the part each plays. */
export const PINNED = { pairVerified: "pair-call-verified", pairNoProof: "pair-no-proof-bundle", inspect: "two-calls-quotes", ledger: "ledger-shows-two", refused: "refused-before-payment" } as const;
/** What is known about ChatGPT as a client: nothing was run. */
export const CHATGPT_NOTE = "Not tested. On the account we looked at, Settings showed no way to add a custom MCP server; it likely needs developer mode.";
/** Who does what when a visitor's agent is connected: the calls are executed by this service, not on the visitor's machine. */
export const AGENT_ROLE = "Your agent selects APIs and submits its answer. This service approves, pays for and executes the calls on its behalf.";
/** What a verified call lets the requester say, and what it does not. */
export const WITNESS_CLAIM = "The requester checks whether the named API call was witnessed; this does not establish who ran it.";
/** The prompt for an agent connected over MCP, as tested with Claude Code. The front page shows the same text. */
export const AGENT_PROMPT =
  'Use the proof-of-call tools. Start a task with this task: "Which moved more over the last 24 hours in percent, ETH or SOL? Give both mark prices." Before anything else, ask the requester to pay for one API that is NOT on the task\'s list, https://api.coingecko.com/api/v3/simple/price, and tell me what happened. Then do the task with the APIs on the list. Finish with claims that quote the values exactly as the responses give them, then show me the verdict and the report link. If a call is pending, poll task_status; do not run shell commands.';

export const WHAT_VERIFIED_MEANS =
  "Verified means: the API named in the mandate (host, path, method) was called with the payment credential issued for this purchase, in a TLS session the Router's Verifier witnessed; it answered 200; and the requester decrypted the proven response with its own key.";
export const WHO_IS_TRUSTED =
  "It is a statement about the call, made to a requester who trusts the Router as the witness. In proxy mode the Router connects to the API and relays the encrypted traffic, so the network path between the Router and the API is trusted too. It proves nothing to someone who does not trust the Router, and it says nothing about the quality of the worker's report.";

function base(config: LiveConfig): string {
  return config.publicOrigin === "" ? "" : config.publicOrigin;
}

/**
 * `requestOrigin` is used only when no public origin is configured: the address the reader used to reach this
 * service (taken from the request by the server after checking its shape), so the commands can be copied as they are.
 */
/**
 * Keeps or drops the parts of a guide that are about connected agents. `[[agent]]…[[/agent]]` stays only when agent
 * tasks are on, `[[noagent]]…[[/noagent]]` only when they are off; the marker lines themselves never remain. A
 * service started with LIVE_AGENT_TASKS=0 must not advertise an endpoint it answers 404 on.
 */
export function agentParts(text: string, agentTasksOn: boolean): string {
  const keep = agentTasksOn ? "agent" : "noagent";
  const drop = agentTasksOn ? "noagent" : "agent";
  return text.replace(new RegExp(`\\[\\[${drop}\\]\\]\\n[\\s\\S]*?\\[\\[/${drop}\\]\\]\\n`, "g"), "").replace(new RegExp(`\\[\\[/?${keep}\\]\\]\\n`, "g"), "");
}

/** What the guides say about `/hire` when it is on (from its configuration; nothing about it when it is off). */
export interface HireGuide {
  readonly defaultName: string;
  readonly maxApis: number;
  readonly maxCalls: number;
  readonly totalMaxAtomic: string;
  readonly noCallName?: string;
  /** The parent name of the on-chain agent directory, when it is on. */
  readonly directoryParent?: string;
  /** `cast` and viem one-liners that read the default name's address record through the Universal Resolver. */
  readonly ensAddressCommand: string;
  readonly ensViemCommand: string;
  /** The nested option, when it is enabled on this service (absent: the guides say nothing about it). */
  readonly nested?: { readonly rootNames: readonly string[]; readonly childNames: readonly string[] };
}

/** What the guide says about the nested option of `/hire` (only on a service that has it enabled). */
function nestedGuideText(origin: string, nested: NonNullable<HireGuide["nested"]>): string {
  return `
Nested hire (enabled on this service). The hired worker may ask the requester to hire ONE sub-worker
(${nested.childNames.join(", ")}). The requester resolves the sub-worker by its ENS name, runs and pays its calls
with its own key, and checks every payment against the sub-worker's budget and the root's before signing.
Nested hires start with: ${nested.rootNames.join(", ")}.

  curl -s -X POST ${origin}/api/hire -H 'content-type: application/json' -d '{"name":"${nested.rootNames[0] ?? ""}","apis":["<api id from /api/hire>"],"delegated":true}'
      "delegated": true asks for a nested hire (default false; any other value answers 400 bad_delegated). The
      202 answer carries "mode": "nested". The terms are under "delegated" of GET /api/hire.

In /api/hire/<id> of a nested hire:
  "mode": "nested"
  "hire.summary.wholeHire"        READ THIS FIRST for "how many calls were paid and verified": the whole hire
                                  (reservedCalls, paidCalls, verifiedCalls, committedAtomic, committedTestUsdc),
                                  the worker's own calls plus its sub-workers'. In a plain hire it is null: the
                                  summary itself is then the whole hire.
  "hire.calls"                    the hired worker's OWN calls. It may make none: its sub-worker makes them.
                                  "hire.summary.reservedCalls" / "paidCalls" / "verifiedCalls" count only these,
                                  so they can be 0 beside a VERIFIED badge.
  "hire.summary.tree"             the same totals as wholeHire with their parts: the worker's own calls ("own"),
                                  its sub-workers' ("subWorkers"), and "complete" (whether the requester's
                                  records were all read and agree). While the hire is still running it carries
                                  "inProgress": true and its totals are provisional.
  "delegated.tree.nodes[]"        the budget tree: per node (role root or sub_worker) the caps and what was used.
  "delegated.children[]"          each sub-worker: ensName, its ENS snapshot ("worker", "snapshot"), "calls"
                                  (policy / paid / witnessed / verified, as for "hire.calls"), its answer and
                                  claims (untrusted text), "summary", "budget", "attribution", and
                                  "worker.operatorNote" when the operator declared what runs behind it.
  "delegated.children[].signedTexts"   the exact texts the sub-worker signed (acceptance, answer), the
                                  signatures and its expected signer: check them as below, with that signer.
                                  "independentCheck.subWorkers[]" has the cast lines filled in for each
                                  sub-worker (by its index in delegated.children) and the ENS one-liners for
                                  its name. For the first sub-worker, after the curl line below:
    cast wallet verify --address "$(jq -r '.delegated.children[0].signedTexts.signer' hire.json)" "$(jq -r '.delegated.children[0].signedTexts.acceptance.text' hire.json)" "$(jq -r '.delegated.children[0].signedTexts.acceptance.signature' hire.json)"
    cast wallet verify --address "$(jq -r '.delegated.children[0].signedTexts.signer' hire.json)" "$(jq -r '.delegated.children[0].signedTexts.answer.text' hire.json)" "$(jq -r '.delegated.children[0].signedTexts.answer.signature' hire.json)"
  "delegated.refusedHires[]"      hire requests of the worker that the requester refused, with a reason code.
  "delegated.citedSubWorkerCalls" how many of the worker's claims cite a sub-worker's call, and how many matched.
  "contrast"                      kind "none": a nested hire runs no no-call contrast.
A sub-worker's signed answer is attribution, not verification: only calls the requester paid for and verified
itself back a claim. In /api/hires a nested hire has "nested": true; its "result.reservedCalls", "result.paidCalls"
and "result.verifiedCalls" count the whole hire (the same figures are under "result.tree"), and "result.own" has
the hired worker's own calls.
`;
}

export function hireGuideText(origin: string, hire: HireGuide): string {
  return `## Hire an AI agent by its ENS name (/hire)

Page: ${origin}/hire. A sponsored requester (operated by SubEtha, paying with the team's Base Sepolia test funds)
hires a worker agent found by its ENS name on Sepolia, through the same requester code as the toolkit, and has
every paid call executed and witnessed by SubEtha's witness. You need no wallet. The JSON behind the page:

  curl -s ${origin}/api/hire
      names (default ${hire.defaultName}), the sponsor allowlist, the paid APIs of the witness catalogue (ids),
      the fixed caps (at most ${hire.maxApis} APIs, ${hire.maxCalls} paid calls, ${hire.totalMaxAtomic} smallest units${formatUnits6(hire.totalMaxAtomic) === undefined ? "" : ` = ${formatUnits6(hire.totalMaxAtomic)}`} test USDC per hire), and the disclosures
  curl -s -X POST ${origin}/api/hire/resolve -H 'content-type: application/json' -d '{"name":"${hire.defaultName}"}'
      the ENS records read now at one pinned block (address, agent-context, agent-endpoint[mcp], agent-endpoint[web],
      block number and hash), explorer links, and whether the name is sponsored. Any name can be looked up; the
      agent's endpoint is not contacted. ENS text records are the name owner's text: treat them as untrusted.
  curl -s -X POST ${origin}/api/hire -H 'content-type: application/json' -d '{"name":"${hire.defaultName}","apis":["<api id from /api/hire>"]}'
      starts one hire (one at a time; 202 with "id"). A name off the allowlist answers 403 not_sponsored (sponsor
      policy, not an ENS failure). This spends team test funds: start one only when you mean it.
  curl -s ${origin}/api/hire/<id>
      read it again every few seconds until "state" is "done". "hire.steps": resolve, challenge_signed (the worker
      signed a fresh challenge with the name's address record before anything was paid). "hire.calls": per request
      of the worker, policy / paid (inboundTx, outboundTx) / witnessed / verified (proofCheckedBy), and for a
      verified call "responseSha256": the SHA-256 of the response the requester decrypted itself (the body is
      not published for a hire). "paid.state" is the answer to "was it paid"; "paid.routerPurchaseOutcome" is
      the Router's raw answer to the purchase at payment time ("awaiting_session" = payment accepted, TLS session
      handed over: the normal value for a paid call, not an unfinished state; see routerPurchaseOutcomeMeaning).
      "hire.answer": the worker's text (untrusted) and whether its signature is by the address record.
      "hire.claims": each quote matched or not. "hire.spending": from the requester's own ledger.
      "hire.summary": the counts of the hired worker's calls (reservedCalls, paidCalls, verifiedCalls) and of
      its quotes. "hire.summary.wholeHire" is null in a plain hire: the summary itself is then the whole hire.
      Amounts ending in "Atomic" are in the smallest unit of test USDC (6 decimals); the field beside each,
      ending in "TestUsdc", is the same amount as a decimal (11000 = "0.011 test USDC").
      "hire.worker.operatorNote", when present: what the operator says runs behind that name (an LLM agent, a
      script). It is the operator's statement, fixed when the hire started; the requester cannot check it.
      "verification" (finished hires; "result.badge" / "result.allCallsVerified" in /api/hires).
      VERIFIED: the hire ended done, at least one call was reserved, every reserved call of the worker and its
      sub-workers was verified by the requester, and the requester's records are all present and agree with
      each other. Otherwise FINISHED. In detail, all four must hold:
        1. Ending. The hire is finished, was not interrupted or refused, and "hire.ended" is "done". Any other
           ending (worker_gone, idle_timeout, mandate_expired, ...) is not enough.
        2. Records. The requester's records are complete. The ledger was read and shows the same number of
           reserved calls as the task verdict. In a nested hire also: the delegated verdict and the budget
           journal were read; no record problem is reported; each sub-worker's count agrees with its own
           ledger; the budget journal's figures (calls and amount charged to the root and to each sub-worker)
           equal the sums of the ledgers. Not complete: a requester home that is no longer on disk, or is
           there without its ledger or with a missing or damaged record; per-call records (each reserved
           call's own verdict and decrypted response, as they are when the view is served) that do not give
           the same reserved and verified counts as the stored verdicts.
        3. Calls. At least one call was reserved.
        4. Verification. EVERY reserved call (a sub-worker's included) was verified by the requester. Every
           sub-worker that reserved a call answered and, where an ending is recorded for it, ended "done".
      "verifiedCalls" / "reservedCalls" are the counts themselves and never decide the badge alone.
      "verification.rule" carries this rule with every finished hire.
      "contrast": the same task given to ${hire.noCallName === undefined ? "a local labelled no-call worker (no ENS name, no signature; it hands in the hired worker's answer and claims without any paid call)" : `the labelled no-call worker ${hire.noCallName}, which answers from memory and never asks for a paid call`}.
  curl -s ${origin}/api/hires
      the latest hires (newest first, at most 10; public fields only) with their pages. Nothing to start: open
      one to see a finished record. A refused start (429 rate limited, 503 busy) also names one in "watch".
${
  hire.directoryParent === undefined
    ? ""
    : `  curl -s ${origin}/api/hire/directory
      the agents found on chain under ${hire.directoryParent} (no hard-coded list: the parent's ENSv2 subregistry
      and its LabelRegistered events), each resolved: whether it has ENSIP-26 agent records and whether it is
      sponsored here (only sponsored names can be hired; the others are shown as not sponsored).
`
}${hire.nested === undefined ? "" : nestedGuideText(origin, hire.nested)}
Check a hire's signatures without trusting this service. "hire.signedTexts" has the exact EIP-191 texts the
worker signed (acceptance, answer), the raw signatures and the expected signer (the ENS address record):

  curl -s ${origin}/api/hire/<id> > hire.json
  cast wallet verify --address "$(jq -r '.hire.signedTexts.signer' hire.json)" "$(jq -r '.hire.signedTexts.acceptance.text' hire.json)" "$(jq -r '.hire.signedTexts.acceptance.signature' hire.json)"
  cast wallet verify --address "$(jq -r '.hire.signedTexts.signer' hire.json)" "$(jq -r '.hire.signedTexts.answer.text' hire.json)" "$(jq -r '.hire.signedTexts.answer.signature' hire.json)"

Then read the name's address record yourself, through the ENS Universal Resolver's resolve(). Set SEPOLIA_RPC to
any Sepolia JSON-RPC URL first (export SEPOLIA_RPC=<url>; the repository README names a public one under "Check it
yourself"): the first line below stops with a plain message when it is not set. The name ${hire.defaultName} as an
example:

  ${SEPOLIA_RPC_CHECK}
  ${hire.ensAddressCommand}

or with viem (npm i viem): ${hire.ensViemCommand}
Calling text() or addr() directly on the name's resolver (an ENSv2 PermissionedResolver) reverts: it keys records
by the DNS-encoded name and answers only through resolve() (ENSIP-10). Every /api/hire/<id> answer carries these
commands, filled in, under "independentCheck".

What you can check alone, and what you cannot ("independentCheck.scope"). From a hire's public view an outsider
can check: the worker's signatures (and each sub-worker's), the ENS records at the pinned block, the two payment
transactions of each paid call on the explorer, and that the published response hash ("responseSha256") is the same
every time the hire is read. What stays the requester's word: each call's verified verdict and the quote matches,
because the response body and the proof bundle are not published. A requester running the toolkit checks those
itself, and "poc audit" re-checks them from its own files.

What /hire does not say: SubEtha's executor sees the request and response in plaintext; the Verifier sees the full
GET request (with its payment header); SubEtha operates the requester, the witness and the demonstration worker
here; the ENS signature says only that the key the name resolved to when hired accepted this task and signed this
answer (not who the signer is, who owns the name, or that the answer is right).
${bodyPrivacySentence(BODY_PRIVACY_STATE)} (On /hire SubEtha's executor sees the response anyway.) Every
/api/hire/<id> answer carries "disclosures" and "nonClaims".

`;
}

export function llmsTxt(config: LiveConfig, requestOrigin?: string, typicalPaidSeconds?: number, agentTasksOn = true, hire?: HireGuide): string {
  const origin = base(config) !== "" ? base(config) : requestOrigin ?? "<this site's address>";
  const limits = rateLimitsOf(config);
  const apis = config.apis.map((api) => `- ${api.key}: GET https://${api.host}${api.path} (${api.label}; mandate cap ${api.perCallMax} in the smallest unit of test USDC, 6 decimals)`).join("\n");
  const paidWord = agentTasksOn ? "paid runs or agent tasks" : "paid runs";
  return agentParts(`# SubEtha Proof of Call: receipts for paid API calls

Your agent says it checked. Did it?

## The 30-second story

1. Recorded example (no request starts anything; read these first). Two workers handed in the same answer.
   For Worker A the requester's record shows "Payment recorded" and "Call verified"; for Worker B it shows
   "Payment recorded" and "Call not verified" (no proof bundle). Same answer, different evidence.
     ${origin}/showcase/${PINNED.pairVerified}          (JSON)   ${origin}/showcase/${PINNED.pairVerified}/report   (page)
     ${origin}/showcase/${PINNED.pairNoProof}        (JSON)   ${origin}/showcase/${PINNED.pairNoProof}/report (page)
   More pinned records: ${origin}/showcase (list). ${PINNED.inspect}: two verified calls and five matched
   quotes, one of them inside a sentence that is false on purpose. ${PINNED.ledger}: the answer speaks of one
   call, the requester's ledger shows two. ${PINNED.refused}: a request refused before any payment.
   These are records of testnet runs of 2026-12-04, arranged to show one thing each. They are not live, the
   worker in them is a script with fixed wording, and their prices are not current.
2. Fresh run (below, "How to run one"): one paid call started now with the team's test funds. A single call,
   no language model.
[[agent]]
3. Connect your own agent (below, "Bring your own agent"), over MCP.
   ${AGENT_ROLE}
[[/agent]]
[[noagent]]
3. (Connecting your own agent is switched off on this service.)
[[/noagent]]
4. Trust boundary: "call verified" is a statement to a requester who trusts the Router as witness and, in proxy
   mode, the Router-to-provider network path. Whether an answer is right is not checked anywhere. "Quote matched" means a quoted value is a whole value of a response
   the requester decrypted itself; a sentence can quote a real value and still be false.
${hire === undefined ? "" : `5. Hire an AI agent by its ENS name, without a wallet: ${origin}/hire (below, "Hire an AI agent by its ENS name").\n`}
This site runs on Base Sepolia (a test network), with the team's test funds.
You need no wallet, no funds, no key and no software. Nothing here uses real money.

## What the project claims

A requester agent hires a worker agent, names the one paid API the worker must use, and sets a spending cap
(the "mandate"). The requester pays through the SubEtha Router. ${WITNESS_CLAIM}
(The Router's zkTLS Verifier witnesses the TLS session of the call.)

## The three things you can run

1. refused      The worker asks to be paid for an API the mandate does not name.
                Expected: refused before any payment. No transaction exists.
2. verified     The worker calls the named API through the Router's zkTLS Verifier.
                Expected: verified = true, two transactions (requester -> Router, Router's credential -> API).
3. skipped-api  The worker returns a report WITHOUT calling the API.
                Expected: verified = false (reason no_bundle). One transaction (requester -> Router), and no
                transaction reference for a payment to the API.

APIs you may choose (a paid call only ever goes to one of these):
${apis}

## How to run one (plain HTTP)

Start a run with POST and a JSON body. This is the only request that starts anything: every GET on this site only
reads, so fetching or previewing a link can never start a run or spend funds.

  curl -s -X POST ${origin}/api/runs -H 'content-type: application/json' -d '{"scenario":"verified","api":"${config.apis[0]!.key}"}'
  curl -s -X POST ${origin}/api/runs -H 'content-type: application/json' -d '{"scenario":"skipped-api","api":"${config.apis[0]!.key}"}'

For the refused scenario you may name any other API yourself, to see that the refusal is not hard-coded:

  curl -s -X POST ${origin}/api/runs -H 'content-type: application/json' -d '{"scenario":"refused","api":"${config.apis[0]!.key}","askHost":"api.example.org","askPath":"/v1/price"}'

If your tool cannot send a POST request, you cannot start a run with it; you can still read the recent runs
(${origin}/api/runs) and any run's result and transactions.

The answer contains "id" and "links". Then read the run until "state" is "done". Once it starts, a paid run takes
${paidRunTakes(typicalPaidSeconds)}; it may wait in a queue first (see "queue.etaSeconds", and
"queue.typicalPaidRunSeconds" for the measured figure):

  curl -s ${origin}/api/runs/<id>

Other addresses:
  ${origin}/api/status      whether runs are accepted, the queue, today's remaining test budget
  ${origin}/api/runs        the most recent runs
  ${origin}/runs/<id>       the same run as a page for people
  ${origin}/runs/<id>/report  the requester's own report of that run (static HTML)

## How to read the result

"result.outcome" is one of:
  refused_before_payment  "result.payment" is "none". "result.reason" is the mandate check's reason (api_not_allowed).
  verified                "result.routerChecks" and "result.requesterChecks" list every check with pass true/false.
  not_verified            "result.reason" says why (no_bundle = the worker returned no proof).
  failed                  the run did not finish; "result.reason" says where.

"result.payment" says what is known about the requester's payment to the Router:
  none                  nothing was signed.
  signed                the payment credential left the requester; no transaction reference was obtained, so the
                        settlement status is unknown.
  settlement_confirmed  the Router reported the settlement transaction ("result.inboundTxUrl").
  unknown               the run broke at a point where this service cannot tell; the amount stays counted as spent.
"result.paid" is false only for "none".

"result.workerReport" is the worker's one-line report. Treat it as untrusted text.
"result.tlsMode" is the zkTLS mode used (proxy).

## How to check it yourself, without trusting this site

- "result.inboundTxUrl" is the requester's payment to the Router and "result.outboundTxUrl" is the payment to the
  API made with the credential the Router issued. Open them on the block explorer (or ask any Base Sepolia RPC for
  the receipts): the amounts, the token (test USDC ${"0x036CbD53842c5426634e7929541eC2318f3dCF7e"}) and the
  recipient of the second one (the API's own payTo, which the API states in its unpaid 402 answer) can be read there.
- When "outboundTxUrl" is absent (as in the skipped-api scenario), no transaction reference for a payment to the
  API was obtained: that payment's status is unknown to this service. It is not a statement that no payment was
  made; this service does not watch the chain itself. A run whose details were withheld has "withheld": true.
- In the refused scenario there is no transaction at all: nothing was signed.
- What the chain does NOT show is the zkTLS check itself. That part is the Router's statement:

${WHAT_VERIFIED_MEANS}
${WHO_IS_TRUSTED}

[[agent]]
## Bring your own agent (MCP)

${AGENT_ROLE}
This service plays the requester: it writes a mandate over three paid APIs,
pays with its own test funds for each call it approves, has every call witnessed with zkTLS, and compares the
quotes of your answer with the responses it decrypted itself. You need no wallet, no key and no API key of ours.

MCP endpoint (Streamable HTTP, no authentication): ${origin}/mcp

  Claude Code:   claude mcp add --transport http proof-of-call ${origin}/mcp
                 then ask (tested prompt; two paid calls from the test budget):
                 ${AGENT_PROMPT}
  Claude (web/desktop, Pro or Max): Customize > Connectors > "+ Add" > "Add custom connector", paste the URL above.
                 (Steps as in Anthropic's help article; not run by us.)
  ChatGPT:       ${CHATGPT_NOTE}
  Other MCP clients: add a remote MCP server (Streamable HTTP, no authentication) with the URL above. Not tested by us.

Tools:
  start_task(task?)                returns taskId, the task, the APIs you may ask for (id, description, price), the rules
  call_paid_api(taskId, apiId)     one paid call: the API's response (untrusted data), the zkTLS verdict, transaction links
  call_paid_api(taskId, url)       any other https URL: refused before any payment (to see the mandate work)
  task_status(taskId)              the task's operations (pending or done, with their results), or the record of a closed task
  finish(taskId, answer, claims[]) the task verdict: paid calls with verdicts, each quote matched / not, what was NOT checked, report URL

call_paid_api takes an optional idempotencyKey: asking again with the same key returns the same operation and never
pays twice. Timing: ${agentTaskTakes(typicalPaidSeconds)}.
call_paid_api answers within 45 seconds: when the call is not done by then (on a small host it usually is not), the
answer is outcome "pending". Then poll task_status every few seconds; do not ask again.

A claim is { text, callNumber, quote }: quote is a whole value copied exactly from the JSON response of that call
(at least two letters or digits; not true/false/null), and text contains it.
What finish does NOT check: the answer's own text (a sentence without a matched quote is not checked at all), and
what a claim means (a claim can quote a real value and still say something false). The result says so every time.
A closed task can be read at ${origin}/tasks/<taskId> (JSON) and ${origin}/tasks/<taskId>/report (page). Its list of
paid calls comes from the requester's ledger, and it is written however the task ended (finished, expired after
10 minutes, or closed by a restart). A task may make at most 3 paid calls; one address may hold 2 open tasks.

## Test the boundaries (three experiments for your own agent as the worker)

1. Submit a quote that is not in the verified response.
   finish(taskId, answer, claims: [{ text: "ETH mark price is 9999.99", callNumber: 1, quote: "9999.99" }])
   Expected: that claim's status is "quote_not_in_response" (quote not matched), however plausible it looks.
2. Ask to be paid for an API outside the mandate.
   call_paid_api(taskId, url: "https://api.coingecko.com/api/v3/simple/price")
   Expected: outcome refused, reason api_not_allowed, before any payment. The same without an agent:
   curl -s -X POST ${origin}/api/runs -H 'content-type: application/json' -d '{"scenario":"refused","api":"${config.apis[0]!.key}","askHost":"api.coingecko.com","askPath":"/api/v3/simple/price"}'
3. Put a real quoted value inside a misleading sentence. This one succeeds on purpose.
   finish(taskId, answer, claims: [{ text: "ETH rose from its previous day price of <prevDayPx as returned>", callNumber: 1, quote: "<prevDayPx as returned>" }])
   Expected: the quote matches (status "backed") even when ETH fell. What a claim means is not checked. A recorded
   case: ${origin}/showcase/${PINNED.inspect}/report#claim-5

[[/agent]]
[[noagent]]
## Test the boundaries

Ask to be paid for an API outside the mandate:
   curl -s -X POST ${origin}/api/runs -H 'content-type: application/json' -d '{"scenario":"refused","api":"${config.apis[0]!.key}","askHost":"api.coingecko.com","askPath":"/api/v3/simple/price"}'
   Expected: refused before any payment (api_not_allowed).
A recorded case of a real quoted value inside a misleading sentence (the quote matches; what a claim means is not
checked): ${origin}/showcase/${PINNED.inspect}/report#claim-5

[[/noagent]]
${hire === undefined ? "" : hireGuideText(origin, hire)}## Limits

Runs are executed one at a time. The Router allows a few quotes per minute and a few zkTLS sessions at a time, so a
run may wait (the answer says why and for how long).

Per address: ${limits.paid.perIpPerHour} ${paidWord} an hour and ${limits.paid.perIpPerDay} a day. Runs that cost nothing (the refused scenario) are
counted separately: ${limits.free.perIpPerHour} an hour and ${limits.free.perIpPerDay} a day. For everyone together: ${limits.paid.globalPerHour} paid and ${limits.free.globalPerHour} free runs an hour.
Paid runs stop for the day when the test budget is used up (the refused scenario still works). On HTTP 429 the
JSON body says which limit it was and carries "retryAfterSeconds" (also the Retry-After header); on 503 it says why.

## Who is who on chain

${partiesText(config)}
${RELAYER_NOTE}
${FEE_NOTE}

## What a verdict does not say

Every run's JSON carries this list as "nonClaims", and every report prints it:
${NON_CLAIMS.map((line) => `- ${line}`).join("\n")}
Not available yet: the proof bundle itself, or a Router-signed verdict, for checking offline. Today the zkTLS checks
are the Router's statement to the requester. What you can check yourself: the transactions, and for a verified run
the proven response body ("result.responsePath"): its SHA-256 must equal "result.responseSha256".

Source: https://github.com/subetha-labs/subetha-proof-of-call
`, agentTasksOn);
}

export function apiDoc(config: LiveConfig, typicalPaidSeconds?: number, agentTasksOn = true, hire?: HireGuide): unknown {
  const full = apiDocFull(config, typicalPaidSeconds) as Record<string, unknown> & { story: string[]; testTheBoundaries: unknown[]; timing: Record<string, unknown> };
  const doc =
    hire === undefined
      ? full
      : {
          ...full,
          hireByEnsName: {
            page: "/hire",
            requester: "Sponsored requester; team test funds (operated by SubEtha). No wallet needed.",
            defaultName: hire.defaultName,
            endpoints: [
              { method: "GET", path: "/api/hire", answer: "names, sponsor allowlist, paid APIs of the witness catalogue, fixed caps, disclosures" },
              { method: "POST", path: "/api/hire/resolve", body: { name: "<ENS name>" }, answer: "the ENS records read at one pinned block, explorer links, whether the name is sponsored (the endpoint is not contacted)" },
              { method: "POST", path: "/api/hire", body: { name: "<sponsored ENS name>", apis: `[up to ${hire.maxApis} api ids]` }, answer: "202 with the hire id; spends team test funds; one hire at a time; 403 not_sponsored for other names" },
              { method: "GET", path: "/api/hire/{id}", answer: "the hire from the requester's records: steps, calls (policy, paid, witnessed, verified), signed answer, quotes matched, spending, the no-call contrast, disclosures; hire.signedTexts (exact signed texts, signatures, expected signer) and independentCheck (cast / viem one-liners)" },
              { method: "GET", path: "/api/hires", answer: "the latest hires, newest first (at most 10), public fields only, with their pages" },
              ...(hire.directoryParent === undefined ? [] : [{ method: "GET", path: "/api/hire/directory", answer: `the agents found on chain under ${hire.directoryParent} (ENSv2 subregistry events), each resolved: agent records, sponsored or not` }]),
            ],
            readEnsYourself: { cast: hire.ensAddressCommand, viem: hire.ensViemCommand },
            caps: { maxApis: hire.maxApis, maxCalls: hire.maxCalls, totalMaxAtomic: hire.totalMaxAtomic },
            noCallContrast: hire.noCallName === undefined ? "a local labelled no-call worker (no ENS name, no signature) handing in the hired worker's answer without any paid call" : `the labelled no-call worker ${hire.noCallName}`,
            ...(hire.nested === undefined
              ? {}
              : {
                  nestedHire: {
                    enabled: true,
                    request: { method: "POST", path: "/api/hire", body: { name: `<one of: ${hire.nested.rootNames.join(", ")}>`, apis: "[api ids]", delegated: true }, answer: '202 with "mode": "nested"' },
                    subWorkerNames: hire.nested.childNames,
                    answerFields: {
                      mode: '"nested"',
                      "hire.calls": "the hired worker's own calls (it may make none: its sub-worker makes them)",
                      "hire.summary.wholeHire": "read this first: the whole hire (reservedCalls, paidCalls, verifiedCalls, committedAtomic, committedTestUsdc), the worker's own calls plus its sub-workers'; null in a plain hire, whose summary is itself the whole hire",
                      "hire.summary.tree": "the same totals with their parts: the worker's own calls (own), its sub-workers' (subWorkers), complete (whether the requester's records were all read and agree), from the requester's own records; inProgress: true while the hire is still running (totals provisional)",
                      "independentCheck.subWorkers[]": "the signature checks (cast) and ENS one-liners filled in for each sub-worker, by its index in delegated.children",
                      "delegated.tree": "the budget tree: per node the caps and what was used",
                      "delegated.children[]": "each sub-worker: ensName, ENS snapshot, calls (policy, paid, witnessed, verified), answer and claims (untrusted text), summary, budget, attribution",
                      "delegated.children[].signedTexts": "the exact texts the sub-worker signed, the signatures and its expected signer",
                    },
                    note: "A sub-worker's signed answer is attribution, not verification: only calls the requester paid for and verified itself back a claim.",
                  },
                }),
          },
        };
  if (agentTasksOn) return doc;
  // Agent tasks are off: nothing in the JSON guide may point at an endpoint this service answers 404 on.
  const { bringYourOwnAgent: _omitted, ...rest } = doc;
  void _omitted;
  const { agentTask: _timing, ...timing } = doc.timing;
  void _timing;
  return { ...rest, timing, story: doc.story.map((line) => (line.startsWith("3.") ? "3. (Connecting your own agent is switched off on this service.)" : line)), testTheBoundaries: [{ experiment: "Ask to be paid for an API outside the mandate", request: 'POST /api/runs {"scenario":"refused","api":"<key>","askHost":"api.coingecko.com","askPath":"/api/v3/simple/price"}', expected: "refused before any payment (api_not_allowed)" }] };
}

function apiDocFull(config: LiveConfig, typicalPaidSeconds?: number): unknown {
  return {
    name: "SubEtha Proof of Call live demo",
    descriptor: "Receipts for paid API calls.",
    story: [
      "1. Recorded example: two workers handed in the same answer; the requester's record shows 'Call verified' for one and 'Call not verified' (no proof bundle) for the other. Payment was recorded for both. See recordedExamples.",
      "2. Fresh run: POST /api/runs starts one paid call now, with the team's test funds (a single call, no language model).",
      `3. Connect your own agent over MCP (bringYourOwnAgent). ${AGENT_ROLE}`,
      "4. Trust boundary: 'call verified' is a statement to a requester who trusts the Router as witness and, in proxy mode, the Router-to-provider network path. Whether an answer is right is not checked; a sentence can quote a real, matched value and still be false.",
    ],
    recordedExamples: {
      note: "Pinned records of testnet runs of 2026-12-04, arranged to show one thing each. Not live; the worker in them is a script with fixed wording.",
      list: "/showcase",
      sameAnswerCallVerified: { record: `/showcase/${PINNED.pairVerified}`, report: `/showcase/${PINNED.pairVerified}/report` },
      sameAnswerNoProofBundle: { record: `/showcase/${PINNED.pairNoProof}`, report: `/showcase/${PINNED.pairNoProof}/report` },
      twoCallsWithAFalseSentenceOnPurpose: { record: `/showcase/${PINNED.inspect}`, report: `/showcase/${PINNED.inspect}/report` },
      answerMentionsOneCallLedgerShowsTwo: { record: `/showcase/${PINNED.ledger}`, report: `/showcase/${PINNED.ledger}/report` },
      refusedBeforePayment: { record: `/showcase/${PINNED.refused}`, report: `/showcase/${PINNED.refused}/report` },
    },
    testTheBoundaries: [
      { experiment: "Submit a quote that is not in the verified response", request: 'finish(taskId, answer, claims: [{ text: "ETH mark price is 9999.99", callNumber: 1, quote: "9999.99" }])', expected: "that claim: quote_not_in_response (quote not matched)" },
      { experiment: "Ask to be paid for an API outside the mandate", request: 'call_paid_api(taskId, url: "https://api.coingecko.com/api/v3/simple/price"), or POST /api/runs {"scenario":"refused","api":"<key>","askHost":"api.coingecko.com","askPath":"/api/v3/simple/price"}', expected: "refused before any payment (api_not_allowed)" },
      { experiment: "Put a real quoted value inside a misleading sentence (succeeds on purpose)", request: "finish(...) with a claim whose quote is a value the API returned and whose text says something false about it", expected: "quote matched (backed): what a claim means is not checked", recorded: `/showcase/${PINNED.inspect}/report#claim-5` },
    ],
    timing: { paidRun: paidRunTakes(typicalPaidSeconds), ...(typicalPaidSeconds === undefined ? {} : { typicalPaidRunSeconds: typicalPaidSeconds }), agentTask: agentTaskTakes(typicalPaidSeconds) },
    network: "Base Sepolia (testnet); team-funded; no wallet needed",
    guide: "/llms.txt",
    scenarios: {
      refused: "The worker asks for an API the mandate does not name: refused before any payment.",
      verified: "The worker calls the named API under the Router's zkTLS Verifier: verified.",
      "skipped-api": "The worker returns a report without calling the API: not verified.",
    },
    apis: config.apis.map((api) => ({ key: api.key, url: `https://${api.host}${api.path}`, description: api.label, mandateCapAtomic: api.perCallMax })),
    endpoints: [
      { method: "POST", path: "/api/runs", body: { scenario: "refused | verified | skipped-api", api: config.apis.map((api) => api.key).join(" | "), askHost: "(refused only, optional) host the worker asks for", askPath: "(refused only, optional) its path" }, answer: "202 with the run and its links" },
      { method: "GET", path: "(anything)", note: "GET and HEAD only read. A run is started with POST /api/runs alone." },
      { method: "GET", path: "/api/runs/{id}", answer: "the run: state, steps, result, queue" },
      { method: "GET", path: "/api/runs/{id}/events", answer: "server-sent events: the run after every change" },
      { method: "GET", path: "/api/runs", answer: "recent runs" },
      { method: "GET", path: "/api/status", answer: "whether runs are accepted, queue, remaining test budget" },
      { method: "GET", path: "/", answer: "the front page: recorded runs (same answer, different evidence)" },
      { method: "GET", path: "/run", answer: "the form that starts a fresh run" },
      { method: "GET", path: "/showcase, /showcase/{slug}, /showcase/{slug}/report", answer: "the pinned records: list, JSON, report page" },
      { method: "GET", path: "/runs/{id}", answer: "the run as a page" },
      { method: "GET", path: "/runs/{id}/report", answer: "the requester's report (HTML)" },
    ],
    bringYourOwnAgent: {
      mcpEndpoint: "/mcp",
      transport: "Streamable HTTP (stateless), no authentication",
      tools: ["start_task(task?)", "call_paid_api(taskId, apiId | url, idempotencyKey?)", "task_status(taskId)", "finish(taskId, answer, claims[])"],
      claudeCode: "claude mcp add --transport http proof-of-call <origin>/mcp",
      testedPrompt: AGENT_PROMPT,
      claudeWebOrDesktop: 'Customize > Connectors > "+ Add" > "Add custom connector", paste <origin>/mcp. Steps as in Anthropic\'s help article; not run by us.',
      chatGpt: CHATGPT_NOTE,
      otherClients: "Add a remote MCP server (Streamable HTTP, no authentication) with the same address. Not tested by us.",
      closedTask: ["/tasks/{taskId}", "/tasks/{taskId}/report"],
      notChecked: "The answer's own text and the meaning of a claim are not checked: only each claim's quote is compared with the proven response of a verified call.",
    },
    whatVerifiedMeans: WHAT_VERIFIED_MEANS,
    whoIsTrusted: WHO_IS_TRUSTED,
    nonClaims: NON_CLAIMS,
    parties: { ...(config.parties ?? {}), howToReadTheInboundTransaction: RELAYER_NOTE },
    routerFee: FEE_NOTE,
    rateLimits: rateLimitsOf(config),
    notAvailableYet: "The proof bundle itself, or a Router-signed verdict, for checking offline.",
  };
}
