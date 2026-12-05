# Requester-executor mode and zUSDC inbound: tasks

Status: **Phase 3: tasks. Draft; opens for its review when Phase 2 has passed its review. Gate: independent review;
no owner confirmation required for this increment (owner instruction, 2026-12-05).** Implements
[`requester-executor-design.md`](requester-executor-design.md) ("design 5.2" etc.) for
[`requester-executor-requirements.md`](requester-executor-requirements.md) (ids M-, F-, E-, C-, O-, D-, T-, A-, Z-,
OA-). Index and review history: [`requester-executor.md`](requester-executor.md). 2026-12-05.

Hours are estimates of focused work. The owner removed the schedule constraint: tasks run in the order below and no
"never cut" item is dropped for a date. Each task ends with its tests run for real (`npm run types`, the named
tests), the staged diff checked for secrets, and — for every implementation section marked ★ — an independent Codex
CLI review (`gpt-6-astra`, read-only) of the actual diff before the next section builds on it. A skipped test is not
a passed test.

## 1. Lanes and ownership (one owner per file)

Two repositories. "new" = created by that lane. A file not listed is edited by nobody; a lane that needs a change
elsewhere asks the owner lane (A arbitrates).

| Lane | Repository | Files and globs (only this lane edits them) |
|---|---|---|
| **A** — protocol, specs | this | new `packages/protocol/src/verifier-session.ts`; `packages/protocol/src/witness.ts` (additive: `session_exists: 409` in `GATEWAY_ERRORS`; exporting the id and hex patterns, one line each); `packages/protocol/src/types.ts` (`REQUESTER_EXECUTOR_NON_CLAIMS`, `callNonClaims`, `taskNonClaims`, `inboundAssetOf` and the zUSDC non-claim); `packages/protocol/src/index.ts`; new `tests/verifier-session-protocol.test.ts`; new `tests/inbound-asset.test.ts`; `specs/requester-executor*.md`; new `specs/reviews/requester-executor-*` |
| **B** — witness | this | new `witness/src/verifier-front.ts`; new `witness/src/session-store.ts`; `witness/src/gateway.ts`; `witness/src/http.ts`; `witness/src/main.ts`; `live/src/main.ts` (mounting the upgrade handler only); `live/deploy/witness.Caddyfile`; `live/deploy/proof-of-call-live.witness.env.example`; `live/deploy/witness-catalogue.example.json` and `live/deploy/poc-router.witness.env.example` (the zUSDC entries and settings, by name); `live/DEPLOY.md`; new `tests/witness/front-harness.ts`; new `tests/witness/verifier-front.test.ts`; new `tests/witness/verifier-front-limits.test.ts` |
| **C** — requester, toolkit | this | new `agents/requester/src/transport-requester-executor.ts`; new `agents/requester/src/forwarder.ts`; new `packages/runtime/src/gated-supervise.mjs`; new `packages/runtime/src/gated-exec.ts`; `agents/requester/src/transport-local.ts`; **`agents/requester/src/transport-witness.ts`** (`session_exists` terminal only); `agents/requester/src/plan-call.ts`; `agents/requester/src/verify.ts`; `agents/requester/src/verdict.ts`; `agents/requester/src/audit.ts`; `agents/requester/src/hire.ts` (the non-claims call at `:846` only); `agents/requester/src/child-runner.ts` (the child's `mode.json` only); `agents/requester-mcp/src/core.ts`; `packages/toolkit/src/**`; `packages/toolkit/build.mjs`; `packages/toolkit/package.json`; new `tests/runtime/gated-supervise.test.ts`; new `tests/requester-remote/fake-executor.mjs`; new `tests/requester-remote/requester-executor-transport.test.ts`; new `tests/requester-remote/requester-executor-resume.test.ts`; new `tests/requester-remote/requester-executor-toolkit.test.ts`; new `tests/requester-remote/witness-session-exists.test.ts` |
| **C-Z** — requester zUSDC (a sub-lane of C: the same writer, **after C3**, because it edits files C owns) | this | in addition to C's files: `agents/requester/src/policy.ts`; `agents/requester/src/router.ts`; `agents/requester/src/report.ts`; `agents/requester/src/task-report.ts`; `tests/policy.test.ts`; `tests/report.test.ts`; new `agents/requester/src/recipient-check.ts`; new `tests/requester-remote/zusdc-recipient-check.test.ts`; new `tests/requester-remote/zusdc-pin.test.ts`; new `tests/requester-remote/zusdc-texts.test.ts`; new `tests/requester-remote/zusdc-toolkit.test.ts`; new `tests/requester-remote/fixtures/zusdc-quote.json` |
| **D** — disclosures, docs, page | this | `README.md`; `docs/**`; `packages/toolkit/README.md`; `live/src/hire.ts` (the `mode` string in `HIRE_DISCLOSURES` and the mode label only); the live page's assets (the mode label only; the page keeps "test USDC"); `specs/README.md`; `tests/hire-page/**` |
| **E** — integration tests | this | new `tests/integration/requester-executor-harness.ts`; new `tests/integration/requester-executor-relays.ts`; new `tests/integration/requester-executor-e2e.test.ts`; new `tests/integration/requester-executor-kill.test.ts`; new `tests/integration/requester-executor-kill-daemon.ts`; new `tests/integration/requester-executor-local-real.test.ts`; new `tests/integration/zusdc-e2e.test.ts`; new `tests/integration/zusdc-local-real.test.ts` |
| **F** — rollout | this | new `evidence/requester-executor-*.md`, `evidence/zusdc-*.md`; no source file |
| **ZR** — Router zUSDC | **Router** (`subetha-labs/subetha-router`, branch `task/private-subetha-exact`) | `src/config.ts`, `src/main.ts`, `src/core/dynamic.ts`, `src/core/private.ts`, `src/http/projection.ts` (and the other `src/` files the note's table names), `tools/private-payer.ts`, new and changed tests under `tests/`, `docs/private-subetha-exact-design.md` and the deployment note. Its own repository rules, review and pull request apply |

Not edited by any lane: `live/src/supervise.mjs`, `live/src/steps.ts`, `witness/src/{store,executor,router-facts,
scheduler,containment,limits}.ts`, `agents/worker/**`, `agents/worker-service/**`, `packages/identity/**`,
`packages/router-client/**`, `packages/runtime/src/{fsutil,lab,test-pause}.ts`, `tests/witness/{harness.ts,
fake-delivery.mjs}`, `tests/integration/delegated-*`, `agents/requester-mcp/src/server.ts`, `live/src/{config,
server,guide,agent-tasks,runner}.ts`, `demo/**`, `package.json`, `package-lock.json` (no new dependency on the
raw-Upgrade path; the WebSocket fallback would add `ws` and is then C's change after A's agreement).
`agents/requester/src/hire.ts` and `live/src/hire.ts` are different files. Texts: C writes design 8.1 and 14.6's
two lines into `plan-call.ts`; A writes 8.2 and the two zUSDC non-claims into `types.ts`; B writes 8.3 into `gateway.ts`; D
writes 8.4.

ZR and lanes A–C run in parallel (different repositories). C-Z waits for C3 (same files, same writer); nothing in
C-Z needs ZR's code — it is written against a recorded zUSDC quote fixture, which ZR supplies from its fixture
Coordinator run (ZR1's first output).

## 2. Order

| # | Task | Lane | Hours | Depends on | Acceptance |
|---|---|---|---:|---|---|
| P1 ★ | Review of the requirements; apply findings | A | 1.5 | — | No open MUST |
| P2 ★ | Review of the design; apply findings | A | 1.5 | P1 | No open MUST |
| P3 ★ | Review of this document; apply findings | A | 1.5 | P2 | No open MUST |
| B0 | **Done (2026-12-05): pass with conditions.** Transport spike (requirements appendix A) | B | done | — | Conditions in design 4 and 5 |
| A1 ★ | Protocol file per design 3 (3.1–3.5), strict parsers and builders, byte-exact vectors. **Reconciles the uncommitted early draft with the reviewed design** (section 6) | A | 4 | P3 | RT-1 |
| A2 | Non-claims constants and the third transport in `callNonClaims` / `taskNonClaims` | A | 0.5 | P3 | Existing verdict tests unchanged |
| A3 | `inboundAssetOf` (symbol, decimals, explorer, pin constants for USDC and zUSDC) and the zUSDC non-claim | A | 0.5 | P3 | `tests/inbound-asset.test.ts` |
| B1 ★ | Front: admission steps 1–12c under the shared mutex, the pre-authentication bounds and the authentication budget, the post-publication re-check, atomic capacity (total, address, payer) returned on every exit, session store, dial, pipe with the 64 KiB bound, destroy on end, restart recovery; step 4 of `POST /v1/executions`; `attachSession` with `sessionBy` and `release` | B | 7 | A1 | RT-2, RT-3, RT-4, RT-6, RT-16, RT-17, RT-18, RT-21, RT-22 (front part), RT-24, RT-29 (the storage-failure table of design 4.3, cancellation, the rejection precedence of design 3.6) |
| B2 | Timers, the 8 MiB rule (no over-cap forwarding), the three stages (`0` / `restricted` with the payer allow-list / `1`), the same allow-list applied to executions of purchases on `WITNESS_RESTRICTED_PROFILES`, `describe()` additions with the published limits, `modesRestricted` and `restrictedPayers`, the 100 ms / 1 s forwarding bounds measured, upgrade mount, Caddyfile, runbook | B | 3 | B1 | RT-5, RT-13 (witness part), RT-26, RT-28 |
| B3 ★ | **Caddy checks on v2.11.9** (a local Caddy of that version with the host's `servers` options and the site block of design 11; confirmed on the host in F1): the non-WebSocket Upgrade passes and is flushed at once; a stream with idle gaps runs past 10 s and up to 180 s; a reload with a stream attached; the pinned binary's full session through it. If any fails: the WebSocket fallback and a re-run | B | 1.5 | B1 | Written result; **never cut**; gates F1 |
| B4 | zUSDC on the witness side: the `inbound` entries in the catalogue example, the two Router settings in the env example (names only), the runbook section of design 14.8 | B | 0.5 | P3 | The 0.1.2 parser reads the example (ZT-4 part) |
| C1 ★ | Gated supervisor, its launcher and recovery check; forwarder; transport (`reserve`, `start`, `collect`): R latch, view read before any retry, bounded retry with fresh preparation, a supervisor per prove attempt with the directory rename, retention rules. **First: freeze the fake executor's contract** in `fake-executor.mjs`'s header | C | 8 | A1 | RT-7, RT-8a, RT-9, RT-10, RT-19, RT-20, RT-22 (R part) |
| C2 ★ | Three-way transport in `plan-call`, `verify`, `verdict`, `audit`, `hire`; resume table; `session_exists` terminal in `transport-witness.ts` | C | 4 | C1, A2 | RT-8 (double part), RT-11, RT-23 |
| C3 ★ | Toolkit: `executionMode` with the rules of design 7 — setup stops without the explicit, acknowledged selection; `--acknowledge-executor-plaintext`; `--acceptance` only for a payer in the published `restrictedPayers`; the run-time refusal `mode_unavailable` (never the other mode) — `mode.json` for root and child, preflight, shipping the supervisor file | C | 3.5 | C1 | RT-10, RT-12 (inheritance), RT-13 (toolkit part), RT-25 |
| CZ1 ★ | zUSDC pin and policy (design 14.3), `InboundPin`, configuration and `poc setup --inbound`, catalogue `inbound` parsing, `create_mandate` refusal, the eighth disclosure line | C-Z | 4 | C3, A3, ZR1's quote fixture | ZT-2, ZT-3, ZT-4 |
| CZ3 ★ | Recipient check through the Coordinator (design 14.9; Z-16): pins, the request, the release rule, the `not_released` ledger outcome, `recipientCheck` in the records, the disclosure variants. **Built only if ZR0 says the endpoint can be relied on; otherwise dropped, and D-6 applies** | C-Z | 2.5 | CZ1, ZR0 | ZT-9, ZT-10 |
| CZ2 | Texts by asset: ledger, report, task report, MCP answers; the recipient per payment recorded | C-Z | 3 | CZ1 | ZT-5 |
| ZR0 | **First step of the zUSDC work.** Read-only check of the Coordinator's `POST /p/<providerId>/exact/verify` against the protocol source (a survey step; or the owner's answer): that it needs no token; that `isValid: true` means an open order of that provider id; the answer for an unknown and for another tenant's recipient; **whether it has side effects** on the order, on rate or per-source counters, or on a later settle of the same authorization; **the submission rules of the deployed authorization, from the protocol source and the zUSDC token contract: `transferWithAuthorization` (any holder can submit) or `receiveWithAuthorization` (payee only); whether the verify path stores the authorization; whether settle requires the Router's bind**; one recorded request / answer pair from the fixture Coordinator. Nothing is called on a hosted system | ZR | 1.5 | P2 | A written finding: rely on it (CZ3 proceeds) or not (Z-16 dropped) |
| ZR1 ★ | Router: the `src/` changes of design 14.2; a recorded zUSDC private quote from the fixture Coordinator handed to C-Z as a fixture | ZR | 4 | P3 | Router `npm run types`; fixture delivered |
| ZR2 ★ | Router: Z-5's tests; the whole Router suite | ZR | 5 | ZR1 | ZT-1 |
| ZR3 | Router: `tools/private-payer.ts` learns the rail; the Router's own review and pull request | ZR | 3.5 | ZR2 | Router review passed; PR open (merge is the owner's, OA-3 / OA-6) |
| D1 | README, ARCHITECTURE, toolkit README, `/hire` strings and mode label; the zUSDC wording (D-6, D-7); the forbidden-phrase test allowing quoted negations | D | 3.5 | A2, A3 | Texts equal design 8 and 14.6; hire-page tests |
| E1 ★ | Doubles end to end through the real front, forwarder and supervisor; counters; the crash matrix with real kills; the delegated case | E | 5.5 | B1, C2 | RT-8, RT-12, RT-13 |
| E2 | The local real run (RT-14) with a real local Router as design 10.1 (first step: establish the composition); the spike's relays, drop points and throttled links re-created under `tests/` | E | 4 | B2, C3 | RT-14 passed, or recorded as partly met by 10.1's fallback; the spike's drop cases reproduced |
| E3 | zUSDC on doubles: one call in each execution mode, and a delegated child under a zUSDC root; the four combinations of modes and assets | E | 3 | CZ2, E1 | ZT-6, RT-27 |
| G1 ★ | Review per implementation lane where not already reviewed per section (B2, C3, CZ2, D1, E) | A | 3 | the lanes | No open MUST |
| F1 ★ | Demo host, requester-executor, by the stages of O-5: deploy at `0` → Caddy matcher → B3 on the host's own Caddy → **`restricted`** with the acceptance payer on the allow-list → RT-15 (in USDC, toolkit set up with `--acceptance`), RT-2's real cases, RT-26 once (flag off during a session, restart, re-enable) → evidence → only then `1` (general availability) and the stage wording of D-5 | F | 3.5 | E2, G1, B3, **OA-1** | A-2 and A-9 recorded; if RT-14 was only partly met, the wording says so |
| ZL | Local zUSDC run against the real testnet Coordinator: the Router's payer tool, then this repository's requester | E + ZR | 2 | ZR3, E3, **OA-4, OA-5** | A-6 (b) recorded |
| ZF ★ | Witness rollout of zUSDC: design 14.8's steps, the zUSDC profiles' limits set and recorded (Z-15), the zUSDC catalogue entries marked restricted, the residual purchase exposure written in the acceptance record; then one paid hire in zUSDC in requester-executor mode (`--inbound zusdc --acceptance`); then general availability of the asset | F | 3 | ZL, F1, **OA-2, OA-3, OA-5** | A-7 recorded |
| G2 ★ | Final review of the whole diff in both repositories; execution record | A | 2 | F1, ZF, D1 | No open MUST |

## 3. Estimate

| Lane | Hours |
|---|---:|
| A (A1 4, A2 0.5, A3 0.5) | 5 |
| B (B1 7, B2 3, B3 1.5, B4 0.5; B0 done) | 12 |
| C (C1 8, C2 4, C3 3.5) | 15.5 |
| C-Z (CZ1 4, CZ2 3, CZ3 2.5) | 9.5 |
| D | 3.5 |
| E (E1 5.5, E2 4, E3 3) | 12.5 |
| F (F1) | 3.5 |
| ZR (ZR0 1.5, ZR1 4, ZR2 5, ZR3 3.5) | 14 |
| ZL, ZF | 5 |
| Gates (P1–P3 4.5, G1 3, G2 2) | 9.5 |
| **Total remaining** | **90 person-hours** |

Of these, about 57.5 are the requester-executor mode and about 31.5 zUSDC inbound (ZR, C-Z, A3, B4, E3, ZL, ZF, a
share of D). Elapsed, with A → (B ∥ C ∥ D ∥ ZR) → C-Z → E → rollout: the critical path is C then C-Z then E3, about
45–50 hours of work in sequence, **an optimistic figure without contingency, not a demonstrated feasibility**, and
F1, ZL and ZF additionally wait for the owner's actions.

## 4. Cut order (an ordering of value, not a schedule)

Already out: `/hire` in the new mode or on zUSDC. If scope must shrink for any reason, least valuable first: the
session-payload
cross-check (design 5.6) → Linux arm64 as a verified requester platform → **F1** (ship switched off, described per
D-5) → and only after all of that, zUSDC inbound, in the order ZF → ZL → E3 / C-Z / ZR.

Enabling rule, independent of any date, by the stages of O-5: **restricted acceptance access** (an allow-list of
payer addresses; marked restricted in the public description) needs B3 passed (on raw Upgrade or on the fallback),
RT-4, RT-8, RT-8a, RT-16, RT-22, RT-24, RT-25 and RT-26 green, RT-14 passed or explicitly recorded as partly met,
and OA-1; **general availability** and the default-making release need A-2 recorded in addition and, where RT-14
was only partly met, A-2 having shown the part it lacked (a real Router, provider and payment header in the path). For zUSDC:
restricted needs ZT-1 and ZT-2 green and OA-2, OA-3, OA-5; general availability needs A-7. A partly met RT-14 stays
written as incomplete (D-5) until it is fully met.

**Never cut:** B3; the session-state read (F-1); authentication before the dial (F-2); the single claim and its exclusion with executions (M-3,
F-4); the facts-only target (F-3); atomic capacity and the deadline re-checks (F-6, F-4); the loopback-only
forwarder (E-2); no downgrade without consent (C-1, C-2); "never re-run" and the view read before a retry (E-4); containment (E-5); retention (E-6); the
binary check (E-3); the disclosures (D-1…D-7); no regression of the default path (M-5); and, whenever zUSDC ships,
Z-2, Z-3, Z-6, the recipient disclosure of Z-7 and Z-13.

## 5. Steps that wait for the owner, and human-sensitive steps

| Owner action (requirements 9.3) | Tasks waiting |
|---|---|
| OA-1 demo-host changes for the mode (Caddy route, flag, restart) | F1 |
| OA-2 dedicated witness Provider registered, its token file on the demo host | ZF |
| OA-3 the Z Router build on the witness Router (merge, drain, profile and settings, restart) | ZF |
| OA-4 which local Provider token file may be used | ZL |
| OA-5 test zUSDC for the paying keys (test ETH, mint → approve → wrap) | ZL, ZF |
| OA-6 npm publication; merges in both repositories | release |

Never done by an agent without the owner's explicit go-ahead: any change on the demo host; Caddy or DNS changes;
placing or reading any facilitator token (file names only, values never printed, logged or committed); registering
a Provider; minting, approving, wrapping or moving funds; npm publication; merges; Router-repository merges.

## 6. Execution record

- **Combined draft** (`specs/requester-executor.md` at `64f670b`): three review rounds (G0), the last an approval
  with carry-overs; then split into three phase documents (2026-12-05). The reviews of the split documents are
  P1–P3 above and are outstanding.
- **B0**, 2026-12-05: transport spike, pass with conditions (requirements appendix A). Run by a separate agent on
  one Mac, loopback only, nothing hosted contacted, no payment. Its scripts are outside the repository; E2
  re-creates the harness under `tests/`.
- **Lane A early draft** (uncommitted in the worktree: `packages/protocol/src/verifier-session.ts`,
  `tests/verifier-session-protocol.test.ts`, small edits in `packages/protocol/src/{witness,types,index}.ts`): it
  comes from an execution step that started before the phases were gated. It is **not accepted work**. Its
  independent review found design defects, now decided in design 3.4, 3.5, 5.2 and 5.6. Task A1 reconciles the
  draft with the reviewed design (adopting, changing or discarding each part) in the execution phase; until then
  nobody builds on it and it is left exactly as it is.
- **Owner**, 2026-12-05: schedule constraint removed; default mode = requester-executor with witness-executor kept;
  no owner confirmation between phases (independent reviews instead); zUSDC inbound in scope.

## 7. Implementation briefs (handed to the writers verbatim)

Common to every lane: work only in your lane's files (section 1); read the requirement ids your tasks name and the
design sections named in your brief; nothing hosted is contacted, nothing is deployed, no real key or token is used
or read; no value of a header, key, token, signature or payload is logged or put in an error. A needed change
outside your files goes to lane A as a question, not into the file.

**Lane A — protocol and formats** (A1, A2, A3; design 3, 8.2, 14.4, 14.6)
- Provide in `verifier-session.ts`, importing from `witness.ts` (`canonicalJson`, `sha256Hex`, `isWitnessOrigin`,
  `Parsed`, and the id and hex patterns, which you may export there):
  - constants `SESSION_TEXT_HEADER`, `SESSION_UPGRADE_TOKEN = "subetha-verifier-stream/1"`,
    `HEADER_SESSION_REQUEST`, `HEADER_SESSION_NONCE`, `SESSION_REQUEST_VERSION`, `SESSION_VIEW_VERSION`,
    `SESSION_PAYMENT_ID` (the route's pattern), `MAX_SESSION_REQUEST_CHARS = 1024`, `MAX_SESSION_HEADER_LINES = 64`,
    `MAX_SESSION_HEADER_BYTES = 8192`, `MAX_SESSION_RESPONSE_BYTES = 16384`, `MAX_SESSION_JSON_DEPTH = 8`,
    `MAX_SESSION_SIGNATURE_AHEAD_MS = 120_000`, `MAX_RETRY_AFTER_MS = 60_000`, `MIN_ATTACH_MS = 15_000`,
    `MIN_DIAL_MS = 10_000`, `MIN_CREDENTIAL_REMAINING_MS = 30_000`, `MIN_RELEASE_MS = 10_000`,
    `MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS = 150_000` and `MIN_ZUSDC_AUTHORIZATION_REMAINING_MS = 10_000` (in
    `types.ts` with the zUSDC pin constants; the offer's `extra.expiresAt` is in Unix seconds, design 3.7), `MAX_ATTACH_ATTEMPTS = 3`,
    `MAX_PROVE_ATTEMPTS = 2`, `MAX_SESSION_BYTES_EACH_WAY = 8 * 1024 * 1024`, `SESSION_IDLE_MS = 30_000`;
  - `SESSION_ERRORS` (code → status, design 3.4), `type SessionError`, and the three sets
    `ATTEMPT_NEUTRAL_SESSION_ERRORS`, `TERMINAL_SESSION_ERRORS`, `CLAIM_CONSUMED_SESSION_ERRORS`;
  - types `VerifierSessionRequest`, `VerifierSessionState`, `SessionEndReason`, `VerifierSessionView`;
  - `sessionRequestText(fields): string`, `sessionRequestTextOf(request, witnessOrigin): string`,
    `sessionSignatureFresh(expiresAtMs, nowMs): boolean`, `encodeSessionRequest(request): string`,
    `decodeSessionRequest(headerValue: unknown, pathPaymentId: string): Parsed<VerifierSessionRequest>`,
    `parseVerifierSessionView(value: unknown): Parsed<VerifierSessionView>` (design 3.5's combinations),
    `sessionErrorBody(code, extra?): string`, `parseSessionError(status: number, body: unknown): { code:
    SessionError; retryAfterMs?: number; view?: VerifierSessionView } | undefined`, `switchingProtocolsHead(nonce):
    string`, `parseSwitchingProtocols(statusCode, headers, nonce): boolean`.
- In `types.ts`: `REQUESTER_EXECUTOR_NON_CLAIMS` (design 8.2 verbatim), `ZUSDC_NON_CLAIM` (design 14.6),
  `callNonClaims(transport: "local" | "witness" | "requester-executor", inbound?: "usdc" | "zusdc")`,
  `taskNonClaims(witness?: { ensWorker; commonOperator?; mode?; inbound? })`, `inboundAssetOf(mandateInbound: {
  network: string; asset: string }): { kind: "usdc" | "zusdc"; symbol: string; decimals: 6; explorerTx: string;
  explorerAddress: string } | undefined`, and the zUSDC pin constants; existing outputs unchanged for existing inputs.
- Tests: RT-1 in full, with design 3.5's additional vectors; `tests/inbound-asset.test.ts`.
- Assume nothing from other lanes. Others assume exactly these exports.
- Acceptance: `npm run types && npx vitest run tests/verifier-session-protocol.test.ts tests/inbound-asset.test.ts
  tests/witness-protocol.test.ts tests/protocol.test.ts tests/ledger-verdict.test.ts`.

**Lane B — witness front** (B1–B4; design 4, 7, 8.3, 11, 14.4, 14.8)
- Provide:
  - `class SessionStore { constructor(dataDir: string); read(paymentId): SessionRecord | undefined; write(record):
    void /* temp, fsync, rename, fsync dir; PublishUncertain as the execution store */; list(): { records;
    unreadable } }`;
  - on `WitnessGateway`: `attachSession(input: { paymentId: string; sessionRequestHeader: string | undefined;
    headers: RequestHeaders; ip: string; clientAlive: () => boolean }): Promise<{ ok: true; nonce: string; verifier:
    net.Socket; sessionBy: number; release(): void; onEnd(reason: SessionEndReason, bytes?: { toVerifier: number;
    fromVerifier: number }): void } | { ok: false; answer: Answer }>` (design 4.2 steps 2–12c under the existing
    `#withLock`; `release` idempotent; `onEnd` writes the terminal record and releases exactly once, also when
    writing `101` fails); `getSession(paymentId, headers, ip): Promise<Answer>`; `#admit` step 4 answering
    `session_exists`; restart recovery of session records in `start()`; the `describe()` additions; `GatewayConfig`
    fields `requesterExecutor: "off" | "restricted" | "on"`, `requesterExecutorPayers: readonly string[]`
    and `restrictedProfiles: readonly string[]`, published as the `restricted: { modes, profiles, payers }` object
    of design 7 whenever either restriction applies (also at mode `0`); membership required for a session when the
    mode **or** the profile is restricted, and for an execution on a restricted profile; recovery that inspects the
    surviving record state (design 4.3),
    `verifierSessions: number`; the pre-authentication bounds and the 15 s budget of design 4.2 step 2; the limits
    published in `describe()` equal to the enforced ones; a `dialVerifier?: (address: string) =>
    Promise<net.Socket>` seam in `GatewayDeps`;
  - `verifierUpgradeHandler(gateway, options): (req: IncomingMessage, socket: Duplex, head: Buffer) => void` in
    `verifier-front.ts` (design 4.2 step 1 with 3.5's bounds, the `101` from lane A's builder, the pipe,
    destroy-on-end, the idle / deadline / byte-cap rules of 4.3 and 3.5); `witnessHandler` routes the view read;
    `live/src/main.ts` and `startWitnessServer` attach it with `server.on("upgrade", …)`;
  - env `WITNESS_REQUESTER_EXECUTOR` (`0` / `restricted` / `1`), `WITNESS_REQUESTER_EXECUTOR_PAYERS`,
    `WITNESS_VERIFIER_SESSIONS` in `witnessFromEnv`.
- Tests: RT-2, RT-3, RT-4, RT-5, RT-6, RT-16, RT-17 (witness part), RT-18, RT-21, RT-22 (front part), RT-24, RT-26,
  RT-13 (witness part), with a counting TCP server as the Verifier double and the existing `FactsDouble`; existing
  `tests/witness/**` green unchanged. B3: the written Caddy result. B4: the example files.
- Assume lane A's exports only. Lanes C and E assume the HTTP behaviour of design 3 and 4, nothing else.
- Acceptance: `npm run types && npx vitest run tests/witness`.

**Lane C — requester and toolkit** (C1–C3; design 5, 6, 7, 8.1)
- Provide:
  - `gated-supervise.mjs`: `node gated-supervise.mjs --id <token> <timeoutMs> <graceMs> <file> [args…]`; fd 3 =
    status lines (`{"ready":{"pgid","token"}}`, `{"code":N}`, `{"group":"empty"|"killed"}`); fd 4 = control (`go\n`
    opens the gate; end-of-file stops everything); the binary started through the fixed core-dump wrapper of
    design 5.3 (arguments positional, never interpolated);
  - `gated-exec.ts`: `startGated(file, args, options: { cwd; env; timeoutMs; killGraceMs? }): Promise<{ identity:
    SupervisorIdentity; release(): void; stop(): Promise<void>; done: Promise<{ code: number; groupConfirmedEmpty:
    boolean }> }>`; `interface SupervisorIdentity { pgid: number; token: string; bootId: string; startedAtMs: number
    }`; `confirmGroupGone(identity, options?: { limitMs?; list?: () => Promise<ProcessRow[]> }): Promise<"empty" |
    "ambiguous">`;
  - `forwarder.ts`: `startForwarder(options: { connectUpstream: () => Promise<Duplex> | Duplex }): Promise<{ port:
    number; closed: Promise<void>; close(): void }>` (binds `127.0.0.1` only, one accept);
  - `transport-requester-executor.ts`: `class RequesterExecutorTransport implements RequesterTransport { readonly
    kind = "requester-executor"; readonly witnessOrigin: string; constructor(options: { home; witnessOrigin; access;
    signText; delivery: { file; srsFile; pathEnv? }; preflight: () => Promise<{ ok: true } | { ok: false; reason }>;
    request?; now?; sleep?; supervisor?: typeof startGated; confirmGone?: typeof confirmGroupGone }) }`, and the
    session resume used by `resumeCall`;
  - the transport unions gain `"requester-executor"`; `ExecutionRecord.session` (design 6);
    `REQUESTER_EXECUTOR_DISCLOSURES` in `plan-call.ts` (design 8.1 verbatim); the three-way branches in
    `plan-call.ts`, `verify.ts`, `verdict.ts`, `audit.ts`, `hire.ts:846`; `testPausePoint` calls at RT-8's
    boundaries; `session_exists` added to `TERMINAL_REFUSALS` in `transport-witness.ts`;
  - `mode.json` in `core.ts` (`modeFor?: () => ExecutionMode`) and `child-runner.ts`; toolkit:
    `PocConfig.executionMode` and `acceptance`, the setup rules of design 7 (stop without the explicit
    `--mode witness-executor --acknowledge-executor-plaintext`; non-interactive failure; `--acceptance` for a
    restricted mode; an existing configuration never rewritten by a capability failure), `transportFor(home)`
    reading `mode.json`, the run-time refusal `mode_unavailable` with **no code path from a `requester-executor`
    home to `POST /v1/executions`**, the supervisor file shipped by `build.mjs` / `package.json`.
- First, before anything else in C1: the header comment of `tests/requester-remote/fake-executor.mjs` freezes the
  fake's session and prove arguments, its output files and the `testPausePoint` names lane E will kill at.
- The binary's environment is the allow-list of design 5.3 and its stdout and stderr are discarded (not
  `packages/runtime/src/lab.ts`'s logging runner) for session and prove; R validates every answer as design 3.6.
- Tests: RT-7, RT-8 (double part), RT-8a (with the core-dump limit asserted from a child), RT-30, RT-9, RT-10, RT-11,
  RT-17 (R part), RT-19, RT-20, RT-22 (R part), RT-23, RT-25, RT-13 (toolkit part), with the fake executor and a scripted front double; existing requester and toolkit tests
  green.
- Assume lane A's exports; the front's HTTP behaviour as the design states it (not lane B's code).
- Acceptance: `npm run types && npx vitest run tests/runtime tests/requester-remote tests/requester-mcp.test.ts
  tests/flow.test.ts tests/integration/delegated-e2e.test.ts`.

**Sub-lane C-Z — requester zUSDC** (CZ1, CZ2; after C3; design 14.3–14.6)
- Provide: `type InboundPin` and `checkInboundPin(pin: InboundPin, quote: PrivateQuote): { ok: true } | { ok: false;
  reason: string }` in `agents/requester/src/policy.ts`, called by `routerFromAccess`'s `signInbound` path before the
  key is read (`router.ts`, replacing `expectInbound`'s shape) and by `checkQuote`; the refusal codes of design
  14.3; `PocConfig.inboundAsset`, `poc setup --inbound usdc|zusdc`, mandates built with the chosen asset, the
  catalogue's `inbound` entries parsed and the profile chosen by asset, `create_mandate` refusing an API without
  the asset, and a vanished zUSDC entry refusing the call (`inbound_asset_unavailable`, never USDC instead); `--inbound
  zusdc --acceptance` for a restricted entry; the two zUSDC disclosure lines of design 14.6; the recipient of each payment in the call record and the ledger line; all
  amounts and labels through lane A's `inboundAssetOf` in `report.ts`, `task-report.ts`, `core.ts`.
- Fixture: `tests/requester-remote/fixtures/zusdc-quote.json`, a recorded private quote from ZR1's fixture
  Coordinator run (no secret in it); the nonce encoding vector comes from it.
- CZ3 (only after ZR0's "rely on it"): `checkRecipient(input: { coordinator: { origin: string; providerId: string };
  credential: string; offer: unknown; fetch?: typeof fetch; now?: () => number }): Promise<"coordinator_verified" |
  "refused" | "unavailable">` in `recipient-check.ts` (5 s, one attempt, no redirects, 4 KiB, no credential of R's),
  called in `plan-call.ts` between signing and the purchase for zUSDC calls; the ledger outcome `not_released`;
  `inbound.recipientCheck` in `call.json`, the ledger line and the verdict; `PocConfig.coordinator`; the string
  variants of design 14.9. Cut order inside the sub-lane: CZ3 goes first.
- Tests: ZT-2, ZT-3 (with the 150 s lifetime bound), ZT-4, ZT-5, and with CZ3 ZT-9, ZT-9a, ZT-10; every existing USDC golden output byte-identical.
- Assume lane A's `inboundAssetOf` and pin constants; the Router's behaviour as the recorded quote shows it.
- Acceptance: `npm run types && npx vitest run tests/policy.test.ts tests/report.test.ts tests/requester-remote`.

**Lane ZR — Router zUSDC** (ZR1–ZR3; Router repository; design 14.1, 14.2 and the Router's own design note)
- Work in `the Router repository (subetha-labs/subetha-router) at ` under that repository's own
  instructions (its `CLAUDE.md` / `AGENTS.md`), on branch `task/private-subetha-exact`.
- Provide: the `src/` changes the note's section 2 lists (default off; private-only; payer recorded; `eventId`
  required; `createOffer` errors mapped; release before the reservation; completion report; no recipient in the
  listing); `tools/private-payer.ts` for the rail; the tests of the note's section 4; a recorded zUSDC private
  quote from the fixture Coordinator, handed to C-Z.
- Do not: touch the Coordinator, deploy, read or place any token, use real funds. The fixture Coordinator
  (`tests/fixtures/subetha-exact-facilitator.ts`) is the only counterpart.
- Acceptance: the Router's `npm run types` and full `npm test`; its independent review; a pull request (not merged).

**Lane D — disclosures, docs, page** (D1; design 8, 14.6)
- Provide: the README's "What this does and does not prove" split by mode with design 8's texts verbatim where a
  string is given, plus the zUSDC paragraph (D-6, D-7 wording of design 14.6); `docs/ARCHITECTURE.md`: design 1's
  sequence, the who-sees-what table of the requirements, the front and the forwarder, the two inbound assets; the
  toolkit README: `poc setup --mode` and `--inbound`, the cost (about 4.2 s and 1.5 GiB on an Apple-silicon Mac;
  2 GiB free required), the slow-link warning, "paid but not verified" on a dropped session, the default mode;
  `specs/README.md`: rows for the three documents; `/hire`: the mode label per hire and the `mode` disclosure.
- Stage wording (design 8.4, D-5), separately for the mode and for zUSDC; D1 writes "built and locally tested; not
  enabled on the public witness" (with the "local acceptance incomplete" addition while RT-14 is partly met); the
  later stages' wording is changed by F1 and ZF's follow-up edits through this lane.
- Tests: the page's strings equal design 8.4; a forbidden-phrase test over `README.md`, `docs/**`,
  `packages/toolkit/README.md` and the page assets that **allows quoted negations and non-claims** (design 8.5).
- Assume lane A's non-claim exports (to quote, not to change).
- Acceptance: `npm run types && npx vitest run tests/hire-page tests/live-server.test.ts`.

**Lane E — integration tests** (E1–E3, ZL with ZR; design 10, 14.7)
- Provide:
  - `requester-executor-harness.ts`: `startWorld(options?): Promise<World>` = the real `WitnessGateway` with the
    front on a loopback listener, the `FactsDouble` and Router double (`tests/witness/harness.ts`, `tests/fakes.ts`,
    imported, not edited), a counting Verifier double, the real transport, forwarder and gated supervisor with lane
    C's fake executor; counters for payments signed, purchases, Verifier accepts, bytes to the Verifier and binary
    starts, all outside the code under test;
  - `requester-executor-relays.ts`: the spike's relays (raw TCP, Upgrade, TLS + proxy), drop-at-N-bytes, delay and
    throttle, FIN-only versus destroy;
  - `requester-executor-e2e.test.ts`: one verified call; RT-9; RT-12; RT-13; RT-22 end to end; the spike's adverse
    cases against the real front;
  - `requester-executor-kill.test.ts` + `requester-executor-kill-daemon.ts`: RT-8 with real SIGKILLs at the pause
    points lane C froze (the pattern of `delegated-kill.test.ts` / `kill-daemon.ts`);
  - `requester-executor-local-real.test.ts`: RT-14 as design 10.1, **keeping its explicit "partly met" fallback**
    in the acceptance wording; skipped, and reported as skipped, without `SUBETHA_ROUTER_CHECKOUT`, the binary and
    the SRS;
  - `zusdc-e2e.test.ts` (ZT-6) and `zusdc-local-real.test.ts` (ZT-7; skipped without the owner's prerequisites,
    which it names by environment variable, never reading a token's value into a log).
- Assume lanes A, B and C merged (E1 needs B1 and C2; E2 needs B2 and C3; E3 needs CZ2). Report defects to the
  owning lane; do not patch their files.
- Acceptance: `npm run types && npm test` (the whole suite); and, with the prerequisites present, the two
  local-real tests not skipped.
