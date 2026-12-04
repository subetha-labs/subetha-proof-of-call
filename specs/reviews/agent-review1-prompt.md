# Independent review: agent mode and the public MCP endpoint (branch `agent-mode`)

You are in the repository root of `subetha-proof-of-call` on branch `agent-mode` (read-only). Read `specs/agent-mode.md` first, then the code: `agents/worker/src/{agent,brains}.ts`, `agents/requester/src/{serve-task,task-verdict,task-report}.ts`, the changes to `policy.ts`, `plan-call.ts`, `work.ts`, `report.ts`, the protocol types, and `live/src/{agent-tasks,mcp}.ts` with the changes to `live/src/{server,service,main,config,guide}.ts`; tests `tests/{agent-mode,live-mcp}.test.ts`. The diff against the branch point follows.

What it is: a worker LLM is given a task and a mandate naming a SET of allowed paid APIs with caps; it asks for paid calls one at a time; the requester approves, pays (team testnet funds), the call runs under a zkTLS Verifier, and the requester verifies. The task verdict has three parts: per-call zkTLS verdicts; a paid-call history built from the requester's ledger; and grounding — each claim `{text, callNumber, quote}` is "backed" only if the quote is a whole JSON value of the response the requester decrypted for a verified call. The same flow is exposed on the public internet as an unauthenticated MCP endpoint (`POST /mcp`, tools `start_task`, `call_paid_api`, `finish`) where a visitor's own LLM plays the worker and our server plays the requester.

Note: `main` has since received two rounds of security fixes to `live/` (durable budget reservations, POST-only creation, process-group termination, proxy address handling). This branch predates them and will be rebased; do not re-report those, but DO report anything in this branch that would bypass or conflict with them (e.g. MCP paths that spend without going through the same budget/queue/pacing/rate-limit code).

Priorities:
1. Payment authority: can the worker (LLM text, MCP tool arguments, hostile API response content fed back to the model) cause a payment to any API outside the mandate, above the per-call/total caps, more calls than allowed, to a different profile/recipient, or without the policy check? Per-API profile selection (`AllowedApi.profileId`) — can a tool argument choose the profile or mismatch API and profile?
2. Grounding soundness: ways a claim is marked "backed" when it should not be — quote matching rules (whole JSON value, numbers and sign/format normalisation, strings containing planted text, duplicate values, empty/short quotes like `0`, `1`, `true`, `null`, nested arrays, unicode/escape tricks), wrong `callNumber`, a quote from an unverified or refused call, claims whose text contradicts the quote; and the honesty of the wording ("Every claim is backed") when the answer contains uncited statements. Is the "answer" text itself checked against claims at all, and does the report say so clearly?
3. History completeness: can a paid call be missing from the history (crash between payment and ledger write, MCP session abandoned, concurrent tasks, task id reuse)?
4. MCP endpoint as a public, unauthenticated, fund-spending surface: task lifecycle and state (ids guessable? can one visitor act on another's task, read another's proven responses or report?), reservation of 24,000 per open task and the 4-open-task limit as a denial-of-service lever, timeouts (tool call exceeding client timeouts while a payment is in flight — what state results?), rate limits and budget shared with the web runs, request size limits, the stateless transport, DNS-rebinding/Origin handling for MCP, CORS, error messages, anything secret in tool results (keys, tokens, payment headers, order values, local paths, internal addresses), and whether tool descriptions/results could carry attacker text into the visitor's LLM as instructions (API response bodies are untrusted — how are they framed?).
5. The model providers: `claude-cli` (arguments passed to the CLI — injection via task text or API response; tools really disabled; working directory; environment inherited — does the child see the requester's key or other secrets?; output parsing), `anthropic-api` (key handling, never logged), turn/token caps, behaviour on malformed model output.
6. Regressions to the single-call flow and to old mandates.
7. Tests that cannot fail or miss the above.

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Then findings `must` (blocks merging to main and exposing `/mcp` publicly) / `should` / `nit`, each with file, line, a concrete scenario and the smallest fix. One line per area found clean. No padding.

---

## Diff

