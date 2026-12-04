# Proof of Call (hiring an agent with a specified API) — design v1

Input: `proof-of-call-requirements.md` v1.1 (R). This design covers only the hackathon slice: two role tools around the **unchanged** SubEtha Router private purchase and the **unchanged** zkTLS lab binary.

## 1. Shape

```
packages/protocol/   types + validators shared by both roles (mandate, task, handoff, work result, verdict, order_id)
agents/requester/    agent A: mandate, plan-call (steps 1–5), verify (steps 8–10), policy check, ledger, verdict
agents/worker/       agent B: work (steps 6–7)
demo/                scripts and the two-terminal walkthrough
```

A and B are separate CLIs (separate processes, separate home directories). They exchange **only files** in a hand-off directory.

## 2. Dependencies on pre-existing work (and why this form)

The Router (`github.com/subetha-labs/subetha-router`) and the zkTLS lab (`subetha-zktls-router`) are pre-existing work. This repository **does not copy their code**. It needs:

| Needed | Taken from | How |
|---|---|---|
| Router HTTP client for `/v1/private/*` and status | Router `src/client/index.ts` (`createRouterClient`) | dynamic `import()` from `$SUBETHA_ROUTER_DIR` at run time |
| Signing the inbound x402 payment (EIP-3009) | Router `tools/x402-payer.ts` (`createX402Payer`) | same |
| The intent envelope bytes | Router `tools/private-payer.ts` (`envelopeBytesOf`) | same |
| `payer-keygen`, `payer-finalize-order`, `executor-session`, `executor-prove`, `payer-decrypt` | lab binary `delivery` | spawned; path from `$SUBETHA_ZKTLS_DELIVERY_BIN` (or `$SUBETHA_ZKTLS_LAB_DIR`), SRS from `$SUBETHA_ZKTLS_SRS_DAT` |

Why a local checkout path instead of a package dependency: neither repository publishes these modules as a package, vendoring would blur what is new, and the Router's modules resolve their own dependencies from the Router's `node_modules` when imported by path. The tools therefore run under `tsx` (the Router modules are TypeScript sources). Everything imported is typed on our side by minimal structural interfaces (`agents/requester/src/router.ts`), so our own type-check does not need the Router sources.

What is implemented here (new): the mandate and its policy check, the `order_id` derivation, A's ledger and budget accounting, the split of the single-party flow into two processes with a file hand-off, the verdict and its checks, and the demo.

## 3. Files and formats

All JSON is UTF-8. Amounts are decimal strings in the asset's smallest unit. Times are Unix milliseconds unless the name ends in `At` with an ISO string noted below.

### 3.1 Mandate (A's private file `mandate.json`)

```json
{
  "version": "subetha-mandate-v1",
  "taskId": "task-…",
  "worker": "agent-b",
  "profileId": "<Router private profile id>",
  "inbound": { "network": "eip155:84532", "asset": "0x…" },
  "allow": [
    { "method": "GET", "host": "api.example.com", "path": "/v1/price",
      "upstream": { "protocol": "x402", "network": "eip155:84532", "asset": "0x…", "payTo": "0x…", "maxAmount": "10000" } }
  ],
  "perCallMaxTotal": "12000",
  "totalMax": "30000",
  "maxCalls": 3,
  "acceptTlsModes": ["proxy"],
  "createdAtMs": 0,
  "expiresAtMs": 0
}
```

`allow[i].upstream` is what A will accept the Router paying upstream for that API (it becomes the intent's `outbound`). `perCallMaxTotal` bounds what A pays the Router for one call (upstream price + Router fee). `host` is lowercase; `path` starts with `/` and has no query.

### 3.2 Task envelope (A → B, `task.json`)

```json
{ "version": "subetha-task-v1", "taskId": "task-…", "instruction": "…",
  "api": { "method": "GET", "host": "api.example.com", "port": 443, "path": "/v1/price" } }
```

### 3.3 Hand-off package (A → B, per call, directory `call-<n>/`)

`handoff.json`:

```json
{ "version": "subetha-handoff-v1", "taskId": "task-…", "callNumber": 1,
  "api": { "method": "GET", "host": "api.example.com", "port": 443, "path": "/v1/price" },
  "tls": { "mode": "proxy", "trust": "mozilla" },
  "verifier": { "address": "127.0.0.1:41234" },
  "finalOrderFile": "order_final.json",
  "deadlines": { "credentialExpiresAt": 0, "sessionBy": 0, "returnBundleBy": 0 } }
```

`order_final.json` (mode 0600) is the lab's final order. It contains the released payment header, which is a **bearer**: it is passed only as this file and never printed. When B is done with the call — success, failure, refusal of the package, or `--skip-api` — B removes **both** its private copy and the copy in this shared directory (unlinked, not securely erased), so the bearer does not stay where both agents can read it. A keeps its own `order_final.json` in its private call directory (it decrypts with that one) and needs neither copy. A consequence: a hand-off package can be worked once; a second `work` on the same call finds no final order. Nothing else secret is in the package: no funding key, no `ownerKey`, no principal token, no Grumpkin secret, no intent preimage of `order_id`.

`returnBundleBy = sessionBy + (attest window − safety margin)`; A computes it from the quote's policy.

### 3.4 Work result (B → A, in the same `call-<n>/`)

`result.json`:

```json
{ "version": "subetha-work-result-v1", "taskId": "task-…", "callNumber": 1,
  "bundleFile": "bundle.json",
  "deliverable": { "text": "…", "responseSha256": "<hex>" } }
```

There is **no status field**: A's verdict takes no statement from B (R AC-D5). `bundleFile` may be absent (B did not produce one); A then records "unverified".

### 3.5 Verdict (A's output, `verdict.json`)

```json
{ "version": "subetha-verdict-v1", "taskId": "…", "callNumber": 1, "orderId": "<64 hex>", "paymentId": "…",
  "verified": true,
  "router": { "status": "delivered_private", "intentMatches": true, "targetMatches": true, "requestLineMatches": true,
              "status200": true, "receiptRecorded": true, "deliveryProof": true, "tlsMode": "proxy" },
  "local": { "decryptOk": true, "verifiedBundleBeforeDecrypt": true, "responseSha256": "<hex>", "responseBytes": 326 },
  "deliverable": { "present": true, "referencesResponse": true },
  "amounts": { "upstream": "10000", "routerFee": "1000", "workerReward": "0", "asset": "0x…", "network": "eip155:84532" },
  "unverifiedReason": null,
  "nonClaims": ["…"] }
```

`router.receiptRecorded` is the receipt check of R FR-D6 in the form the Router's status allows: `private.outbound.receiptSha256` is present and is 64 lowercase hex. The Router reaches `delivered_private` only after its attest found a receipt header in the proven response and checked it against the issued credential, and it keeps and exposes only that header's **digest** — not its name or value (the raw header is Provider-written text). A's check is therefore "the Router recorded a receipt digest", not "A saw the receipt header"; the verdict's `nonClaims` say so.

`verified` is true only if every `router.*` check and `local.decryptOk` and `local.verifiedBundleBeforeDecrypt` hold. `deliverable.referencesResponse` is reported separately: it is not part of "the API was called".

### 3.6 A's ledger (`ledger.jsonl`, append-only, each line fsynced before the next step)

Durability: an append writes the whole line (short writes are continued; a write that makes no progress is an error), fsyncs the file, and fsyncs the directory when the append created the file. Private files are written as temp file → complete write → fsync → rename → fsync of the parent directory. Any failure throws and the caller stops; nothing is signed after a failed append. This relies on the operating system honouring `fsync`; it was tested with simulated short and failing writes, not with a power cut.

Events: `mandate_created`, `call_reserved {callNumber, orderId, intentSha256, quoteId, paymentId, total, upstream, routerFee}`, `call_refused {callNumber?, reason}` (before a reservation; consumes nothing), `call_signed`, `call_purchase {outcome, reason?}`, `call_handed_over`, `call_verdict {verified, unverifiedReason?, routerStatus?}`.

Budget: `consumed = Σ total of call_reserved`; `calls = count of call_reserved`. A reservation is written **before** signing and is never removed (R §6). `callNumber` is `calls + 1` at reservation time; an `order_id` appears in at most one `call_reserved`, and at most one `call_verdict` with `verified: true` exists per `orderId` (R AC-D4).

## 4. `order_id` derivation (R FR-D2)

```
lp(x)     = 4-byte big-endian length of x ‖ x
digest    = sha256( lp("subetha-proof-of-call-v1") ‖ lp(utf8(taskId)) ‖ lp(decimal(callNumber)) ‖ lp(random16) )
order_id  = "0"×32 ‖ hex(digest[0..16])        (64 lowercase hex characters)
```

The upper 16 bytes are zero so the value is always a canonical field element for the lab. `random16` is 16 random bytes kept only in A's private call directory.

## 5. Policy check (pure function, runs on the Router's quote before the reservation and the signature)

Inputs: mandate, ledger summary `{consumed, calls, usedOrderIds}`, A's own intent facts `{host, path, method, orderId, payerPk, intentSha256, outboundMaxAmount, inboundMaxTotal, taskId, callNumber, random16}`, the quote, `now`. It refuses (fixed reason code) unless **all** hold:

1. `now < mandate.expiresAtMs` and `now < quote.approval.deadlineMs`.
2. `(method, host, path)` is in `mandate.allow`.
3. `order_id` recomputed from `(taskId, callNumber, random16)` equals the intent's and is not in `usedOrderIds`.
4. The quote is for A's intent: `private.intentSha256`, `private.orderId`, `private.payerPk`, `private.target {host, 443, path}`, `private.method` all equal A's; `quote.routeId == mandate.profileId`.
5. Inbound leg: `private.inbound.network/asset` equal the mandate's; `total := private.inbound.total` equals `pricing.total` and the offer's `amount`; `total ≤ perCallMaxTotal`; `total ≤ inboundMaxTotal`. The offer is the object that gets signed, so it is checked in full: its `payTo` equals the quote's declared inbound recipient `private.inbound.payTo` (identical, or EVM addresses differing only in letter case; a missing value on either side refuses), and its `extra.routeBinding` equals the binding of THIS purchase, `private|<profileId>|<METHOD>|<url>|<intentSha256>` with each element URI-encoded, rebuilt from the mandate's profile, A's method, `https://<host><path>` and the intent digest A computed itself. Refusals: `inbound_recipient_mismatch`, `route_binding_mismatch`.
6. Outbound leg: `private.outbound.network/asset/payTo` equal the allowed API's `upstream`; `amount ≤ upstream.maxAmount`; `routerFee := total − amount ≥ 0`.
7. TLS mode (`private.tls.mode == "proxy"` → proxy; no `tls` field → mpc; anything else → refuse) is in `acceptTlsModes`.
8. Budget: `consumed + total ≤ totalMax` and `calls + 1 ≤ maxCalls`.

On success it returns `{total, upstream, routerFee, tlsMode}` for the ledger. The check never reads anything supplied by B.

## 6. Sequence and which process does what

A `plan-call`:
1. Read the mandate and ledger; refuse early if expired or exhausted (no I/O).
2. `payer-keygen --method GET` with the derived `order_id` → `keys/` (0700), `order.json`.
3. Build the intent bytes (Router `envelopeBytesOf`) with `outbound = allow[i].upstream`, `inbound = {network, asset, maxTotal: perCallMaxTotal}`.
4. `privateQuote`. Store the quote without the `ownerKey` in `quote.json`; store the `ownerKey` in `owner.json` (0600).
5. Policy check. Refusal → `call_refused`, print the reason, exit non-zero. **Nothing was signed; the Router saw no payment.**
6. Print the disclosures (R FR-D9). Append `call_reserved` (fsync). **Read both deadlines again** (mandate expiry, quote approval deadline) as the last step before the signer; if either has passed, nothing is signed, `call_purchase {outcome: "not_signed", reason: "<mandate_expired|quote_expired>_before_signing"}` is recorded and the reservation stays consumed. Otherwise sign the inbound credential with the funding key from the environment. Append `call_signed`.
7. `privatePurchase`. Any outcome other than `awaiting_session` → `call_purchase {outcome}`, exit non-zero, **no retry**.
8. Write `payment_header.json`, `release.json` (0600); `payer-finalize-order` → `order_final.json`.
9. Write the hand-off package (copy `order_final.json` with 0600) and `call_handed_over`.

B `work`:
1. Read `task.json` and `handoff.json`; refuse if the package's `api` differs from the task's. Refuse if any of three deadlines has passed: `sessionBy`, `returnBundleBy`, `credentialExpiresAt`.
2. Read `order_final.json` once (bounded) and check **its contents** against the task B accepted — the order is what the executor runs, so the envelope around it is not enough: `target.host`, `target.port`, `target.path` and `request.method` equal the task's API; `order_id` has the task-bound form of §4 (upper 16 bytes zero, 64 lowercase hex; the task envelope carries no order id, so B checks the form, not the value); a payment header is present (its value is not read). Refusals: `final_order_unreadable`, `final_order_differs_from_task:<field>`. The checked bytes are written to B's executor directory (0600); `executor-session` (adds `--tls-mode proxy` in proxy mode) runs against `verifier.address`.
3. `executor-prove` → `bundle.json`.
4. Build the deliverable from the response B saw (its executor's private file) and attach that response's sha256. Write `bundle.json` and `result.json` into the hand-off directory.
5. On every exit after the package was read (success or failure): remove B's copy of the final order and the copy in the shared hand-off directory (§3.3).

A `verify`:
1. Read B's `result.json` (untrusted; validated; may be missing).
2. Poll the Router status until `attesting` or a terminal state (bounded by `sessionBy + 60 s`).
3. If a bundle exists and the state is `attesting`: `privateAttest`.
4. Read status; fetch the record; write `record.json`.
5. `payer-decrypt` with `--intent` and `--release` (always), A's `keys/`, A's `order_final.json`, expected host/443/path.
6. Decide the verdict (§3.5), write `verdict.json`, append `call_verdict`.

`verify` runs **one at a time per call**: runs in one process are queued, and a lock file (`verify.lock`, created exclusively in A's private call directory) keeps other processes out. A run that cannot take the lock waits a bounded time (20 × 500 ms) and then stops with `verification_in_progress` and no verdict; a lock left by a crashed run is not taken over automatically and is removed by hand. Under the lock the ledger is read first: if the call already has a `call_verdict` with `verified: true`, `verify` returns the saved `verdict.json` unchanged (`recorded: "earlier"`) — no Router request, no new ledger line, no replacement of the saved verdict. If that saved verdict is missing or is not this call's, `verify` stops with `verified_verdict_record_missing_or_modified` instead of deciding again. An earlier *unverified* verdict does not block a later run. The pure verdict function keeps its `order_already_verified` refusal as a second guard; `verify` no longer reaches it.

## 7. Failure handling

Every row of R §6 maps to: budget stays consumed once `call_reserved` exists; no step is retried automatically; `verify` always ends with a verdict (`verified: false` with a reason code among `no_result`, `no_bundle`, `invalid_result`, `router_unreachable`, `not_delivered:<status>[:<reason>]`, `router_check_failed:<check>`, `decrypt_failed`). A session timeout is recorded as unverified without assigning blame to B.

## 8. Demo

1. A creates a mandate allowing one API with caps.
2. A `plan-call` for an API **outside** the mandate → refused by the policy check before any payment (shown: refusal reason, ledger unchanged, Router received no purchase).
3. A `plan-call` for the allowed API → hand-off package.
4. B `work` → bundle + one-line report.
5. A `verify` → `verified: true`, decrypted response sha256 equals the one attached to the report.
6. Second allowed call where B runs `work --skip-api` (returns a report but no bundle) → `verified: false (no_bundle)`.

`demo/run-local.sh` runs this against a local Router with the lab's fixture CA; `demo/run-testnet.sh` against a Router with real PKI and testnet assets. Both take every location and credential from environment variables.

## 9. What this design does not do

No check by A of the receipt header's name or content (the Router's status exposes only its digest; §3.5). No change to the Router or the lab binary; no remote B; no POST; no Router-signed receipt; no payment of B; no isolation between A and B beyond separate processes and directories (R SR-D2).

## Notes from the first live run (2026-12-04)

- The requester reads `GET /v1/purchases/{paymentId}` directly. The Router's own client returns a narrowed projection that drops the `private` section, which holds every field the verdict checks (`intentSha256`, `verifier.*`, `proof.delivery`, `tls.mode`). The direct read accepts only the projection of the payment it asked for.
- The worker finds the response bytes in the executor directory at `private/secret.json` (`payload_hex`), as assumed; confirmed against a real session.
- The Router's status after a worker that never opens the session is `awaiting_session` until `sessionBy`, then `unknown` with `private_session_timeout`. The verdict is `unverified (no_bundle)` in both states.
