# WX-1 — Router attestation across parties: **PASS**

Record kind: experiment or gate (no run of worker-executor mode)

Gate of `specs/worker-executor-requirements.md` section 7; procedure of `specs/worker-executor-design.md`
section 15 (revision 3). Synthetic: fixture provider, fixture CA (`lab-fixture-ca`), loopback only, no funds.

## What was run

| | |
|---|---|
| Date | 2026-12-05, 13:11:21Z – 13:11:35Z (final run; two earlier runs of the same procedure also passed) |
| Router | `subetha-router` at `8c7b0fa` (later than `ec61dc6`), unmodified; plus the one uncommitted experiment file `tests/wire/wx-worker-executor.local.test.ts` (sha256 `03c5d655…79bee4`, 1,488 lines, holds WX-1 and WX-2a) |
| This repository | `539272e` (the design documents were uncommitted working copies at the time) |
| `delivery` binary | sha256 `fb330265653d23a8cfbfef05500b408d9e488a7f5d0ba84f2f23f77ac976c92e`; `capabilities` = `{"tls_modes":["mpc","proxy"]}`; built in another checkout of the Router repository at `0c927ed`, whose `zktls/` differs from `8c7b0fa` only in Linux build scripts and licence files (`git diff --stat`) |
| SRS | sha256 `7eaff854…1dc1fb25` (public parameters) |
| Platform | macOS 26.1 (Darwin 25.1.0, arm64), Apple M4 Pro (12 cores), 48 GB, Node v22.23.4, APFS |
| Prerequisite | `npx vitest run tests/wire/private-x402.test.ts -t proxy` in the Router checkout: 10 passed, 15 skipped by the filter (the proxy cases ran) |
| Command | `SUBETHA_ZKTLS_LAB_DIR=<lab> SUBETHA_ZKTLS_SRS_DAT=<srs> npx vitest run tests/wire/wx-worker-executor.local.test.ts -t "WX-1"` |

World: the wire test's world in proxy mode (real Router child, x402 provider fixture that verifies the EIP-3009
signature, verifying facilitator fixture), with `private.sessionTimeoutMs = 180,000` (the production value) instead
of the wire test's 600,000.

## Procedure as run, and results

1. **R**: `payer-keygen` (GET `/v1/paid-snapshot`), intent, quote, purchase (HTTP 200, `awaiting_session`),
   `payer-finalize-order`. At the purchase answer: `credentialExpiresAt - now` = 599,255 ms (the fixture offers
   600 s), `sessionBy - now` = 179,932 ms. R's directory then held: `intent.json`, `keys/order.json`,
   `keys/secret.json`, `order_final.json`, `payment_header.json`, `release.json`.
2. **Hand-over by copy**: a new directory `W/` in the OS temporary directory (outside R's directory and outside
   the Router's world directory); only `order_final.json` copied. Listing of `W/` before step 3:
   `["order_final.json"]`.
3. **W**, two separate OS processes, `cwd = W/`, environment exactly `PATH` and `DELIVERY_SRS_DAT`:
   - `delivery executor-session --executor-dir W/executor --order W/order_final.json --verifier-addr <address from
     the purchase answer> --host test-server.io --port 443 --path /v1/paid-snapshot --trust lab-fixture-ca
     --timeout-secs 120 --tls-mode proxy` → exit **0**, 154 ms; the provider fixture received exactly one paid request;
   - `delivery executor-prove --executor-dir W/executor --order W/order_final.json` → exit **0**, 2,181 ms (the
     binary reports about 1.07 GiB of memory for the proving key).
4. **Return by copy**: only `W/executor/bundle.json` → R. 83,947 bytes, sha256
   `7ce162102f53fd2243c7bbd42e6ab3609c9961b5bee5386d4b834e0d21f303fd`.
5. **R**: `POST /v1/private/purchases/{id}/attest` with R's owner key → HTTP 200, `status: "delivered_private"`.
   `GET /v1/purchases/{id}` → `status: "delivered_private"`, `private.attest = { result: "delivered_private",
   bundleSha256: "7ce16210…f303fd" }` (equal to step 4), `private.tls.mode: "proxy"`. Record: HTTP 200.
   `payer-decrypt` (with `--intent` and `--release`) → exit 0, `verified_bundle_before_decrypt: true`; decrypted
   body sha256 `9c5a5a40a2326400d22b3548e44dbf0e33ae93d07b2d8efa879c247a804a7ee6` = the provider fixture's body.
6. **Negative controls**, each on its own purchase:
   - (i) W ran the session with an order whose `target.path` differs by one character (and `--path` to match):
     exit **1** after 92 ms, `status line not 'HTTP/1.1 200 OK'`; no bundle; no paid request recorded by the
     provider; an attest on that purchase → `409 attest_not_ready`; the Router then shows `unknown`
     (`private_session_timeout`). **Refused.**
   - (ii) R attested the good bundle on another purchase whose session had completed: `409 attest_foreign`, state
     still `attesting`. **Refused.** (Also: another principal attesting that purchase → `404 not_found`.)

## What was supplied to W (no isolation is claimed)

R and W ran as the same OS user on one machine; nothing prevents a process from reading another directory, and
this experiment does not show isolation. What it shows is what W's commands were **given** and that they **need
nothing else**:

- Files: `order_final.json` only — the final order, which contains the payment header (a bearer for the paid request).
- Environment: `PATH`, `DELIVERY_SRS_DAT` (the SRS, public). Arguments: as in step 3; every path is inside `W/`.
- Never given: R's `keys/` (the delivery secret), the intent, the release, the header file, R's owner key, the
  Router principal token (the last two existed only in the test process's memory).
- **Run 1**: R's whole directory had mode `000` while both W commands ran (a listing attempt failed) → both exit 0.
- **Repeat (a second purchase)**: R's directory was **renamed away** for the duration of W's step and renamed back
  for step 5 → session exit 0, proof exit 0, attested `delivered_private` with the bundle's digest, decryption
  verified, body equal. **Passed.**

## Side measurements

- **W's payload against R's decrypted body.** After the session, the field `payload_hex` of
  `W/executor/private/secret.json` decodes to bytes whose sha256 is `9c5a5a40…7a804a7ee6` — equal to R's decrypted
  body. No other file under `W/executor` contains the body. (So `responseSha256` of design 3.5 can be taken from
  that field; and that file is the plaintext W must remove.)
- **Size of `W/executor`**: after the session 4,145 bytes (`private/oracle.json` 231, `private/secret.json` 1,131,
  `server_chain.json` 2,040, `session.json` 743); after the proof 88,092 bytes (+ `bundle.json` 83,947). With the
  order file the run directory is about 90 KB — far below the planned 32 MiB cap, for this small GET response.

## Verdict

**PASS.** Step 5: `status: "delivered_private"`, `private.attest.result: "delivered_private"`,
`private.attest.bundleSha256` = the returned bundle's sha256, decryption with `verified_bundle_before_decrypt:
true`, body equal; the repeat with R's directory moved away passed; both negative controls refused.

## Deviations from the written procedure

1. Only the helpers the cases need were copied from `tests/wire/private-x402.test.ts` (world, Router start, HTTP,
   keygen for GET, intent, quote and purchase, finalize, decrypt), not everything before its first `describe`.
2. The session window was set to the production 180 s.
3. W's directory is in the OS temporary directory, and both the mode-000 run and the renamed-away repeat were done.
4. The binary was built in another checkout of the Router repository (same `zktls/runner` source).

## Not shown

- Isolation between R and W (same user, same machine).
- That the Verifier itself refuses a session for a different order: in negative control (i) the visible failure is
  the provider fixture's non-200 answer to the altered path, relayed through the Verifier. A control in which the
  altered order would still be answered 200 by the provider was not run.
- A POST call, a larger response, MPC mode, a public-PKI provider, a real payment.
- Anything about a worker on another machine or network (WX-2a measures timing; WX-3 the worker host).
