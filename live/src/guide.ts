/**
 * The two guides the service serves: `/llms.txt` (plain text, written for an AI assistant or a person with curl)
 * and `/api` (the same facts as JSON). Both are generated from the configuration, so they never name an API or a
 * limit the service does not have.
 */
import { FEE_NOTE, RELAYER_NOTE } from "../../agents/requester/src/report.js";
import { NON_CLAIMS } from "../../packages/protocol/src/index.js";
import { rateLimitsOf, type LiveConfig } from "./config.js";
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
    : `one paid call takes about ${typicalSeconds} seconds on this host (the median of its recent verified calls), so a task of 2 calls about ${2 * typicalSeconds} seconds and one of ${TASK_CALLS} about ${TASK_CALLS * typicalSeconds} seconds, plus any wait in the queue`;
}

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
export function llmsTxt(config: LiveConfig, requestOrigin?: string, typicalPaidSeconds?: number): string {
  const origin = base(config) !== "" ? base(config) : requestOrigin ?? "<this site>";
  const limits = rateLimitsOf(config);
  const apis = config.apis.map((api) => `- ${api.key}: GET https://${api.host}${api.path} (${api.label}; mandate cap ${api.perCallMax} in the smallest unit of test USDC, 6 decimals)`).join("\n");
  return `# SubEtha Proof of Call: live demo

This site runs the Proof of Call flow for you on Base Sepolia (a test network), with the team's test funds.
You need no wallet, no funds, no key and no software. Nothing here uses real money.

## What the project claims

A requester agent hires a worker agent, names the one paid API the worker must use, and sets a spending cap
(the "mandate"). The requester pays through the SubEtha Router. Afterwards the requester can tell whether the
worker really called that API, because the Router's zkTLS Verifier witnessed the TLS session.

## The three things you can run

1. refused      The worker asks to be paid for an API the mandate does not name.
                Expected: refused before any payment. No transaction exists.
2. verified     An honest worker calls the named API through the Router's zkTLS Verifier.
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

## Bring your own agent (MCP)

Your own model can be the worker. This service then plays the requester: it writes a mandate over three paid APIs,
pays with its own test funds for each call it approves, has every call witnessed with zkTLS, and compares the
quotes of your answer with the responses it decrypted itself. You need no wallet, no key and no API key of ours.

MCP endpoint (Streamable HTTP, no authentication): ${origin}/mcp

  Claude Code:   claude mcp add --transport http proof-of-call ${origin}/mcp
                 then ask: "Use the proof-of-call tools: start a task, do it, and show me the report link."
  Claude (web/desktop, Pro or Max): Customize > Connectors > "+ Add" > "Add custom connector", paste the URL above.
  ChatGPT and other MCP clients: add a remote MCP server (custom connector / developer mode) with the URL above.
                 (Not tested by us with ChatGPT.)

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

## Limits

Runs are executed one at a time. The Router allows a few quotes per minute and a few zkTLS sessions at a time, so a
run may wait (the answer says why and for how long).

Per address: ${limits.paid.perIpPerHour} paid runs or agent tasks an hour and ${limits.paid.perIpPerDay} a day. Runs that cost nothing (the refused scenario) are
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
`;
}

export function apiDoc(config: LiveConfig, typicalPaidSeconds?: number): unknown {
  return {
    name: "SubEtha Proof of Call live demo",
    timing: { paidRun: paidRunTakes(typicalPaidSeconds), ...(typicalPaidSeconds === undefined ? {} : { typicalPaidRunSeconds: typicalPaidSeconds }), agentTask: agentTaskTakes(typicalPaidSeconds) },
    network: "Base Sepolia (testnet); team-funded; no wallet needed",
    guide: "/llms.txt",
    scenarios: {
      refused: "The worker asks for an API the mandate does not name: refused before any payment.",
      verified: "An honest worker calls the named API under the Router's zkTLS Verifier: verified.",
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
      { method: "GET", path: "/runs/{id}", answer: "the run as a page" },
      { method: "GET", path: "/runs/{id}/report", answer: "the requester's report (HTML)" },
    ],
    bringYourOwnAgent: {
      mcpEndpoint: "/mcp",
      transport: "Streamable HTTP (stateless), no authentication",
      tools: ["start_task(task?)", "call_paid_api(taskId, apiId | url, idempotencyKey?)", "task_status(taskId)", "finish(taskId, answer, claims[])"],
      claudeCode: "claude mcp add --transport http proof-of-call <origin>/mcp",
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
