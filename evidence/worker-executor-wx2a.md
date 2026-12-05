# WX-2a — timing against the credential's minimum lifetime, conservative harness: **PASS (condition C)**

Record kind: experiment or gate (no run of worker-executor mode)

Gate of `specs/worker-executor-requirements.md` section 7 (WX-2, first part); procedure of
`specs/worker-executor-design.md` section 15, revision 3 ("WX-2a: the harness"). **The front, the registration
and the worker service are stand-ins** written in the test file; the Router, its facts listener, the Verifier, the
`delivery` binary, the supervisor, the signatures, the hashes, the durable writes and the TLS hops are real.
Synthetic: fixture provider and CA, loopback, no funds. The real path is measured again in WX-2b.

## What was run

| | |
|---|---|
| Date | 2026-12-05, 13:11Z – 13:20Z (10 runs per condition, 30 runs, all in one invocation after WX-1) |
| Router | `subetha-router` at `8c7b0fa`, unmodified; the uncommitted experiment file `tests/wire/wx-worker-executor.local.test.ts` (sha256 `03c5d655…79bee4`) |
| This repository | `539272e`; design revision 3 as an uncommitted working copy |
| `delivery` binary | sha256 `fb330265653d23a8cfbfef05500b408d9e488a7f5d0ba84f2f23f77ac976c92e` (48 MB; `tls_modes: mpc, proxy`); SRS sha256 `7eaff854…1dc1fb25` |
| Supervisor | the requester-executor increment's real `packages/runtime/src/gated-supervise.mjs`, the copy of the lane-C work tree (sha256 `72799bd6…abc7a77f`); the version merged at `539272e` has another sha256 (`381ee303…`) and was not the one run |
| Platform | macOS 26.1 (arm64), Apple M4 Pro (12 cores), 48 GB, Node v22.23.4; durable writes on APFS (internal SSD); the machine was in ordinary use: 1-minute load average 3.1 – 5.9 during the runs |
| Command | `SUBETHA_ZKTLS_LAB_DIR=<lab> SUBETHA_ZKTLS_SRS_DAT=<srs> WX_GATED_SUPERVISE=<gated-supervise.mjs> WX2A_RUNS=10 npx vitest run tests/wire/wx-worker-executor.local.test.ts -t "WX-1\|revision 3"` |

## The harness, step by step (what is real in each)

World as WX-1 (proxy mode, `sessionTimeoutMs` 180,000) with `ROUTER_PRIVATE_FACTS_PORT` set: **the facts listener
started and every facts read returned the purchase's facts** (30 reads per condition, 0 failures; each checked for
HTTP 200, the payment id, a recorded payer and a `finalOrderB64`).

Network: three links R↔S, R↔W, W↔S, each a shaping TCP relay: every chunk is delivered `rtt/2` after it was read,
bytes are paced to the bandwidth per direction (strict FIFO), and the first bytes of every new connection are held
one extra round trip (the TCP handshake). No loss, no jitter. Every hop is **HTTPS, TLS 1.3, a new connection per
request**. The attach is an HTTP `Upgrade` on the W↔S link; after the `101` the S stand-in pipes that same TLS
connection to the Verifier, and W's loopback forwarder pipes the binary to it — so every session byte crosses the
shaped link inside TLS.

Credential: the provider fixture's offer was set to `maxTimeoutSeconds: 42` (the smallest whole number of seconds
with which the Router's 40 s minimum at issue is always met), so the **real** `credentialExpiresAt - t0` was
40.8 – 41.9 s; in addition every check and margin uses the **effective expiry `E = min(credentialExpiresAt, t0 +
40,000)`** = `t0 + 40,000` in every run. `t0` = the purchase answer received.

| # | Who | Real operations in the harness | Interval |
|---|---|---|---|
| 0 | R → W, R | HTTPS reservation (W: durable record `reserved`); keygen, quote, EIP-3009 signature, purchase | — |
| 1 | R | `payer-finalize-order`; canonical sha256 of the order; grant text; **EIP-191 signature**; grant record published (temp + fsync + rename + fsync directory) | `D_fin` = `t0` → `K_reg` |
| 2 | R → S | **`K_reg`**; HTTPS `POST` of the grant, the owner key and the final order padded to 40 KiB. S: JSON parse, **facts read**, **signature recovery**, sha256 over the 40 KiB, canonical digest compared with the facts' order, registration record published; R: durable note of the answer | `a` |
| 3 | R → W | **`K_ho`**; R's latch published; HTTPS `POST` of the envelope (order padded to 40 KiB, grant, target, deadlines). W: parse, task-secret comparison (constant time), replay lookup (one file read), **signature recovery** of the grant | `b` |
| 4 | W → S | **`K_admit`**; canonical digest of the order; **sha256 of the whole `delivery` binary** (the pin); execution record `admitted` published; order file written (fsync); answer to R; loopback forwarder; **the real gated supervisor started** (ready, nothing run); its identity published; **session-request signature**; `attach_sent` published; HTTPS request with `Upgrade`. S: **signature recovery**, **facts read** | `c` |
| 5 | S | **`K_att`**; claim record (`attaching`) published; **second facts read** (extra work, kept as conservative) | `d` |
| 6 | S → W | **`K_dial`**; TCP connect to the purchase's Verifier; **`attached` published before the `101`**; the `101`; W reads it; **W's `attached` state published** | `e` |
| 7 | W → P | **`K_gate`**; **gate state published**; gate opened: the supervisor runs the real `delivery executor-session … --tls-mode proxy` against the forwarder; the provider fixture receives the paid request: `t_req` | `f` |
| 8 | W, R | session exit `t_done`; `executor-prove`; execution statement signed, `bundle_ready` published; R collects the bundle over HTTPS (R↔W), recovers the statement's signer, **attests to the Router with its owner key, reads the record, decrypts** | `D_sess`, `D_prove` |

W sent nothing between its request head and the `101`: the S stand-in listened on the socket in that window, and
**no early byte arrived in any run**. A run counts only if it verified (step 8).

## Results (milliseconds; min / median / max over 10 runs)

| | A: RTT 0, unshaped | B: RTT 150 ms, unshaped | C: RTT 300 ms, 1 Mbit/s |
|---|---|---|---|
| real `credentialExpiresAt - t0` | 40,942 / 41,123 / 41,790 | 40,930 / 41,224 / 41,806 | 40,798 / 41,317 / 41,899 |
| `E - t0` | 40,000 | 40,000 | 40,000 |
| `D_fin` | 36 / 41 / 59 | 37 / 53 / 76 | 40 / 148 / 295 |
| `a` (`K_reg` → `K_ho`) | 36 / 44 / 53 | 497 / 507 / 523 | 1,328 / 1,374 / 1,436 |
| `b` (`K_ho` → `K_admit`) | 21 / 24 / 34 | 401 / 405 / 415 | 1,152 / 1,203 / 1,229 |
| `c` (`K_admit` → `K_att`) | 105 / 123 / 166 | 494 / 526 / 549 | 912 / 1,058 / 1,132 |
| `d` (`K_att` → `K_dial`) | 14 / 16 / 37 | 12 / 19 / 30 | 14 / 36 / 64 |
| `e` (`K_dial` → `K_gate`) | 33 / 37 / 69 | 108 / 119 / 147 | 184 / 288 / 310 |
| **`f` (`K_gate` → `t_req`)** | 90 / 103 / 144 | 2,325 / 2,380 / 2,414 | **14,911 / 14,954 / 14,999** |
| `t_req - t0` | 354 / 378 / 548 | 3,887 / 4,017 / 4,089 | 18,576 / 19,132 / 19,333 |
| **`E - t_req`** | 39,452 / 39,623 / 39,646 | 35,911 / 35,983 / 36,113 | **20,667 / 20,869 / 21,424** |
| `D_sess` (`K_gate` → exit) | 178 / 189 / 247 | 3,105 / 3,189 / 3,243 | 21,808 / 21,896 / 21,965 |
| **`sessionBy - t_done`** | 179,245 / 179,453 / 179,508 | 174,977 / 175,054 / 175,290 | 153,362 / 153,622 / 154,470 |
| `D_prove` | 2,165 / 2,198 / 2,345 | 2,184 / 2,223 / 2,299 | 2,175 / 2,330 / 2,531 |
| bundle collection (R↔W) | 4 | 460 / 467 / 474 | 1,849 / 1,851 / 1,856 |
| bytes W → S on the link (attach + stream) | ≈ 593,900 | ≈ 594,100 | ≈ 594,500 |
| bytes S → W on the link | ≈ 1,581,900 | ≈ 1,581,600 | ≈ 1,583,200 |
| sessions exit 0 / verified / early byte | 10 / 10 / 0 | 10 / 10 / 0 | 10 / 10 / 0 |
| provisional checks of section 2 at the six points | all passed | all passed | all passed |

W's run directory: 5,957 bytes after the session, 89,904 bytes after the proof (order, supervisor and execution
records, `executor/`), in every run.

**Why `f` is 15 s in condition C.** One proxy-mode session moves about 0.59 MB from the executor to the Verifier
and about **1.58 MB from the Verifier to the executor** before and around the provider request (the same figures
as the requester-executor spike: 631 KB / 1.64 MB). At 1 Mbit/s the larger direction alone needs 12.7 s. `f` is
bandwidth-bound there, not latency-bound: with 300 ms RTT and no rate limit the same step took 4.8 – 4.9 s
(preliminary data, below).

## Thresholds derived (section 2's recursion; `M(x)` = 1.5 × worst `x`; each rounded up to a second)

| | A | B | C |
|---|---|---|---|
| `M(a)` / `M(b)` / `M(c)` | 80 / 50 / 249 | 785 / 622 / 823 | 2,154 / 1,844 / 1,698 |
| `M(d)` / `M(e)` / `M(f)` | 55 / 103 / 216 | 46 / 220 / 3,621 | 97 / 465 / **22,499** |
| `T_gate` = max(10,000, `M(f)`) | 10,000 | 10,000 | **23,000** |
| `R_dial` = max(10,000, `M(e)` + `T_gate`) | 11,000 | 11,000 | **24,000** |
| `R_att` = max(15,000, `M(d)` + `R_dial`) | 15,000 | 15,000 | **25,000** |
| `T_admit` = `M(c)` + `R_att` | 16,000 | 16,000 | **27,000** |
| `T_handover` = `M(b)` + `T_admit` | 17,000 | 17,000 | **29,000** |
| `T_register` = `M(a)` + `T_handover` | 18,000 | 18,000 | **32,000** |
| ordered (`T_register ≥ … ≥ T_gate`) | yes | yes | yes |
| `T_register + max(D_fin)` (must be ≤ 40,000) | 18,059 | 18,076 | **32,295** |
| `M(a) + M(b)` (for `MIN_RESERVATION_REMAINING_MS`, plus the purchase and finalize timeouts) | 130 | 1,407 | 3,998 |

These thresholds are valid **for the condition they were measured under and no other**, on this harness.

## Verdict

| Condition | Request before `E` | Session before `sessionBy` | Verified | `T_register + max(D_fin) ≤ 40,000` | Result |
|---|---|---|---|---|---|
| A | 10 / 10 | 10 / 10 | 10 / 10 | 18,059 | PASS |
| B | 10 / 10 | 10 / 10 | 10 / 10 | 18,076 | PASS |
| C | 10 / 10 | 10 / 10 | 10 / 10 | 32,295 | **PASS** |

**WX-2a: PASS** (condition C passes). Every real operation of the table was performed in every run (facts reads,
signatures and recoveries, the pin hash, the supervisor start, the durable publications, HTTPS through the relay);
nothing was replaced by a sleep.

**How thin the pass is in C.** With the derived thresholds a call is admissible only if at least 32.0 s of the 40 s
remain at `K_reg`, i.e. R has at most about 7.7 s between the purchase answer and the registration; the observed
worst was 0.3 s. At `T_gate` = 23 s, W must still have 23 s at the gate, while the provisional constant was 10 s:
**under C the provisional thresholds of section 2 are too low at every check from `K_gate` back to `K_reg`**, and the
front's inherited 15,000 / 10,000 are far below what the rest of the path needs (the design already says the
upstream checks carry the difference).

## Deviations from the written procedure, and choices where it was silent

1. **`t_req`** is taken by wrapping the provider fixture's `seen.paid.push` in the test process (the fixture runs
   in that process), not by a timestamp added to a copied fixture. Same instant.
2. **Credential lifetime**: the fixture was not copied; its `402` header encoder is wrapped in the test process so
   that the offer says 42 s. Both the real expiry and `E` are recorded; `E` is used for every check.
3. **Signed texts** are JSON stand-ins with the fields of a grant, a grantee session request and an execution
   statement, not the 7.5 / 7.6 texts; signing and recovery are the account library's EIP-191 primitives
   (`signMessage`, `recoverMessageAddress`; the identity package signs with the same `signMessage`).
4. **Final-order digest**: the Router's `finalOrderB64` and the file `payer-finalize-order` writes are the same JSON
   value in different byte forms, so a plain sha256 of the two differs (the first trial was refused on it). All
   parties compare the sha256 of a canonical form (sorted keys). S additionally hashes the 40 KiB it received.
5. **Supervisor**: named by `WX_GATED_SUPERVISE` (not `SUBETHA_POC_CHECKOUT`); the lane copy, see the table above.
   The forwarder is started before the supervisor (the supervisor's arguments contain its port).
6. **`K_att`** is taken after the signature recovery and the first facts read, **`K_dial`** after the second facts
   read. The S stand-in does no capacity accounting besides publishing the claim record.
7. The reservation round trip was done but not timed in this revision (preliminary values below).
8. TLS between the roles uses the wire test's fixture certificate with a fixed server name.
9. The optional "copied fixture offering exactly the minimum" was done as item 2; an offer of exactly 40 or 41 s was
   not tried (the Router refuses an issued credential with less than 40,000 ms left, so 40 cannot pass).

## Preliminary, superseded (revision 2 harness; not WX-2a)

Run earlier the same day with plain-HTTP stand-ins, no check-point timestamps and no Upgrade (the session went
through a separate relay connection). **Its shaped conditions are not usable**: that relay used one timer per
chunk, which under pacing could deliver chunks out of order (one run hung, one lost its session). The unshaped
conditions completed 10 / 10 with every bundle collected (ms, min / median / max):

| Condition | registration | hand-over | attach | gate → `t_req` | `t_req - t0` | real credential remaining at `t_req` |
|---|---|---|---|---|---|---|
| loopback | 6 / 15 / 23 | 32 / 49 / 101 | 11 / 23 / 39 | 76 / 84 / 178 | 187 / 249 / 580 | 40,745 / 41,193 / 41,745 |
| RTT 50 ms | 113 / 136 / 161 | 157 / 223 / 254 | 125 / 169 / 196 | 921 / 946 / 994 | 1,391 / 1,703 / 1,786 | 39,091 / 39,585 / 40,171 |
| RTT 150 ms | 326 / 343 / 393 | 405 / 434 / 464 | 358 / 381 / 403 | 2,432 / 2,518 / 2,554 | 3,791 / 3,852 / 3,981 | 37,025 / 37,377 / 37,928 |
| RTT 300 ms, no rate limit | 611 / 620 / 623 | 639 / 656 / 665 | 613 / 622 / 630 | 4,797 / 4,853 / 4,908 | 6,728 / 6,814 / 6,874 | 34,152 / 34,593 / 35,161 |

Reservation round trip in those runs: 5 / 10 / 42, 112 / 142 / 161, 331 / 349 / 364 and 607 / 612 / 617 ms. The
revision 1 procedure (generic stand-ins) is in the file and was not run.

## Not shown

- The real front, worker service and requester transport, a reverse proxy, two or three machines, a real network
  (loss, jitter, congestion control): WX-2b and the paid run.
- Any condition worse than C. At this stream size the larger direction alone needs about 12.7 s at 1 Mbit/s and
  about 25 s at 0.5 Mbit/s, so a link much slower than C cannot fit in 40 s; where exactly it stops was not measured.
- A POST call or a larger response (the stream volume may differ), MPC mode.
- A loaded or slower worker host, a slow disk (all durable writes here cost a few milliseconds on an internal SSD);
  WX-3.
- More than one call at a time; all stand-ins shared one process and one machine with the Router and the Verifier.
- Worst cases beyond 10 runs per condition.
