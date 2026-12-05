# B3 — Caddy v2.11.9 checks for the Verifier-session stream

Task B3 of `specs/requester-executor-tasks.md` (design 4.1, 11; requirement O-5). Date: 2026-12-05. Round 1:
12:53–13:11 UTC. Round 2 (after review 1; sections A, B, C): 13:20–13:27 UTC.
Code under test: branch `task/requester-executor` at `539272e` (a shallow clone of the public repository). Round 2
used the checkout's current `live/deploy/witness.Caddyfile`, which has `stream_close_delay 200s` on the session
route (not yet pushed; the file was copied into the scratch directory).

## Result

**PASS: isolated Caddy transport compatibility; production acceptance pending (F1).**

A second, isolated Caddy v2.11.9 process on the demo host, with the host's `servers` options and B4's site block,
carried `subetha-verifier-stream/1` in every run below. The raw (non-WebSocket) Upgrade ships; the WebSocket
fallback is not triggered. What this does not establish is listed in "Not shown": it is not the host's own Caddy
instance, not a public network path, and not the real binary.

| # | Check | Result |
|---|---|---|
| 1 | `caddy validate`: the isolated Caddyfiles, B4's template alone, and the template under the host's global block | PASS |
| 2 | The non-WebSocket Upgrade passes; first bytes flushed at once, both directions | PASS |
| 3 | Refusals: the front's status and body unchanged; a body over the limit is refused | PASS (observations F-2, F-3, F-4) |
| 4 | Idle gaps of 28 s, past 10 s and 30 s, up to 180 s; ended by the front | PASS |
| 5 | `caddy reload` with a stream attached | RESULT: cut at once without `stream_close_delay`; kept with it (details in B) |
| 6 | 2 MiB each way, sha256 intact, byte counts in the session record | PASS |
| 7 | Access log: what is logged; the session request before and after the filter line | PASS |
| 8 | The pinned real binary's full session through Caddy | NOT RUN (belongs to E2 / F1) |
| A | A client that leaves before the `101`, through Caddy (FIN and reset; authentication held, dial held) | PASS: same outcome as without Caddy in 12 of 12 runs |
| B | Reload semantics: a changing reload, a removed route, a stream older than the delay, a stop | RESULT (four answers below) |
| C | Log filter with `resp_headers>X-Subetha-Session-Nonce delete`; access log and `http.log.error` | PASS |

The answers the runbook and the design need, in one place:

- **Pre-101 disconnect (A).** "No consumed accept after a pre-101 disconnect" **holds through Caddy for a
  disconnect while authentication is pending**: in 6 of 6 runs the front saw the client's FIN or reset within 2 ms,
  no claim was published, the Verifier double saw no accept, and the same purchase attached afterwards (`101`). A
  disconnect **during the dial** (the claim already published, the Verifier already accepted) consumes the
  purchase's single session — with and without Caddy alike (6 of 6 each): zero bytes forwarded, the record
  `closed` / `peer_closed`, capacity released, a later attach `409 session_exists`.
- **Reload (B).** A stream keeps the `stream_close_delay` of the configuration **it was opened under**. With 200 s
  it survived the tested reloads and ended at the front's 180 s limit. A reload that changes the delay or removes
  the route does not end existing streams; new requests to a removed route get Caddy's `404`. A stream opened
  before the delay was installed is cut by the reload that installs it. Stopping the Caddy process cuts every
  stream within milliseconds, whatever the delay.
- **Logs (C, 7).** With the two filter lines neither the session request nor the nonce is written, in the access
  log or in `http.log.error`. The host's filter today has neither line.

Six smaller observations, F-2 to F-7, are in "Observations". None of them fails a check. (F-1 was the reload
result of round 1; it is now section B.)

## Where and how it was run

Owner decision 2026-12-05: the checks ran **on the demo host**, next to the live services and without touching
them, through a **second, isolated Caddy process** started from the host's own binary. Everything was on loopback:
no testnet, no funds, no Router, no DNS or firewall change.

Placeholders used in this file: `<caddy>` = the host's Caddy binary (the one the live unit runs); `<live
Caddyfile>` = the live unit's configuration file; `<scratch>` = this task's scratch directory in the login user's
home; `<clone>` = the clone of the repository inside it.

| | |
|---|---|
| Host | Amazon Linux 2023, `Linux 6.18.62-127.181.amzn2023.aarch64`, 4 CPUs, 7.7 GiB |
| Caddy | `<caddy> version` → `v2.11.9 h1:bhZtcRKQOq0fuLvEgCdPYvUxXyGn9kzjG4lh2332DTE=` |
| Node | `v22.23.5`, npm `10.9.9`; `npm ci` in `<clone>`: `added 159 packages in 6s` |
| Isolated Caddy | `XDG_DATA_HOME=<scratch>/xdg-data XDG_CONFIG_HOME=<scratch>/xdg-config <caddy> run --config <scratch>/Caddyfile.<variant> --adapter caddyfile`; admin `127.0.0.1:2029`; HTTPS on `127.0.0.1:18443` with `tls internal` (its own CA under `<scratch>/caddy-storage`); nothing bound on a public address |
| Gateway under test | a real `WitnessGateway` with the mode on behind `startWitnessServer` (the listener with the upgrade handler) on `127.0.0.1:18610`, built with `FrontHarness` of `tests/witness/front-harness.ts`; Router facts are the harness's double; payers are generated per run |
| Verifier doubles | three loopback TCP servers: `echo` (returns every byte), `greet` (writes 8 bytes at accept, then echoes), `volume` (writes 2 MiB at accept, hashes what it receives) |
| Client | Node `tls.connect` to `127.0.0.1:18443`, SNI and `Host: witness.test`, ALPN `http/1.1`, the certificate verified against the isolated instance's root; the exact request bytes of `FrontHarness.attachText`. Controls go straight to `127.0.0.1:18610` |

The scripts (`gw.mts`: the gateway, the doubles and a loopback control port; `client.mts`: the checks; `mk.sh` /
`mk2.sh`: the Caddyfile variants) are scratch files, not in the repository. `client.mts <check>` below means
`node --import tsx ../client.mts <check>` run in `<clone>`.

The host's global options were read from `<live Caddyfile>`, which is world-readable and holds no secret
(`<caddy> adapt --config <live Caddyfile>`, read-only):

```
srv0 {"listen":[":443"],"read_timeout":10000000000,"read_header_timeout":10000000000,"idle_timeout":60000000000,"max_header_bytes":16000}
```

Its global log filter today deletes `request>uri`, `Referer`, `Payment-Signature`, `Authorization`,
`X-Router-Owner-Key`, `X-Router-Principal` and `Cookie`. **It does not delete `X-Subetha-Session-Request`** (two of
the template's three lines are already there) **nor the response header `X-Subetha-Session-Nonce`**. The live
unit reloads with `<caddy> reload --config <live Caddyfile> --force`. The live sites have no `log` directive.

### The isolated Caddyfile

Each variant = the global block below + the template's site block, taken from `live/deploy/witness.Caddyfile` by
`sed` (from the line `witness.subethalabs.com {` to the end), not retyped.

```
{
	admin 127.0.0.1:2029
	persist_config off
	skip_install_trust
	auto_https disable_redirects
	http_port 18080
	https_port 18443
	default_bind 127.0.0.1
	storage file_system {
		root <scratch>/caddy-storage
	}
	servers {
		timeouts {
			read_header 10s
			read_body 10s
			idle 60s
		}
		max_header_size 16KB
	}
	log default {
		output file <scratch>/caddy.log
		format filter {
			wrap json
			fields {
				request>uri delete
				request>headers>Referer delete
				request>headers>Payment-Signature delete
				request>headers>Authorization delete
				request>headers>X-Router-Owner-Key delete
				request>headers>X-Router-Principal delete
				request>headers>Cookie delete
				# variants B, C, T…: request>headers>X-Subetha-Session-Request delete
				# variants T…:       resp_headers>X-Subetha-Session-Nonce delete
			}
		}
	}
}

witness.test:18443 {
	tls internal
	log
	# ... the template's site block, unchanged, except the four upstream ports (below) ...

	@gateway_session {
		method GET
		vars_regexp {http.request.orig_uri} ^/v1/verifier-sessions/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$
	}
	handle @gateway_session {
		request_body {
			max_size 1KiB
		}
		reverse_proxy 127.0.0.1:18610 {
			header_up X-Forwarded-For {remote_host}
			flush_interval -1
			# variants C, T: stream_close_delay 200s     T30: stream_close_delay 30s
		}
	}
	# ...
}
```

Variants (each loaded into the isolated instance only, `--address 127.0.0.1:2029`):

| Round | Variant | Template | Filter | Session route |
|---|---|---|---|---|
| 1 | `A` | pushed (`539272e`) | the host's, as it is today | as the template then was: no `stream_close_delay` |
| 1 | `B` | pushed | + session-request line | no `stream_close_delay` |
| 1 | `C` | pushed | + session-request line | + `stream_close_delay 200s` |
| 2 | `T` | **the checkout's current file** | + session-request line + nonce line | `stream_close_delay 200s` (as the template now has it) |
| 2 | `T30` | current | as T | `stream_close_delay 30s` |
| 2 | `NODELAY` | current | as T | the `stream_close_delay` line removed |
| 2 | `NOROUTE` | current | as T | the session matcher and its `handle` removed |

### Deviations of the isolated instance from the template and the host

| Deviation | Why | Bearing on the result |
|---|---|---|
| Site address `witness.test:18443` with `tls internal`; `admin`, `http_port`, `https_port`, `default_bind`, `storage`, `skip_install_trust`, `persist_config off`, `auto_https disable_redirects` | isolation from the live Caddy (ports 80, 443, 2019; its storage) | none on the proxying; the certificate is from a local CA, not ACME |
| `log` in the site block, and `output file` on the default logger | the live sites have no `log` directive, so the host writes no access log today | checks 7 and C show what an access log would carry, and what the error log carries today |
| Upstreams `8610/8510/8790/8791` → `18610/18510/18790/18791` | `18610` is the test gateway; the other three point at closed ports so that no request of this task can reach a live service | none for the session route |
| The gateway is built by the test harness, not by `witness/src/main.ts` | no Router on this path | the client address the gateway uses is the harness's `x-test-ip`; `main.ts`'s reading of `X-Forwarded-For` is not exercised (what Caddy sends is recorded in check 2) |

**The template needed no change to validate or to work.** `stream_close_delay 200s` followed from check 5 and is
now in the checkout's template; round 2 ran with it.

## Checks of round 1

Payment ids, nonces and digests in the excerpts are per-run test values of the harness; no credential or
session-request value is reproduced.

### 1. `caddy validate` — PASS

```
$ <caddy> validate --config <scratch>/Caddyfile.A --adapter caddyfile      -> Valid configuration   (also B, C; round 2: T, T30, NODELAY, NOROUTE)
$ <caddy> validate --config <clone>/live/deploy/witness.Caddyfile --adapter caddyfile
                                                                           -> Valid configuration   (the template alone; round 2: the current file too)
$ <caddy> validate --config <scratch>/Caddyfile.host-shape --adapter caddyfile
                                                                           -> Valid configuration
```

`Caddyfile.host-shape` is the host's global block (with the three filter lines) followed by the template's site
block unchanged — the shape it will have on the host, without the demo site. Loading logs this warning three times,
once per gateway route (F-6):

```
{"level":"warn","msg":"Unnecessary header_up X-Forwarded-For: the reverse proxy's default behavior is to pass headers to the upstream"}
```

### 2. The non-WebSocket Upgrade passes and the first bytes are flushed at once — PASS

`client.mts c2` (variant A). One attach through Caddy, one directly, 50 one-byte echoes each (the first written in
the turn the `101` was read):

```
via caddy:
  HTTP/1.1 101 Switching Protocols
  Alt-Svc: h3=":18443"; ma=2592000
  Connection: Upgrade
  Server: Caddy
  Upgrade: subetha-verifier-stream/1
  X-Subetha-Session-Nonce: b0cc902a0e73e7331c2c145dccd3e1e2
  Date: Sat, 05 Dec 2026 13:01:23 GMT
  parseSwitchingProtocols: true   requestTo101Ms: 19.43
  firstByteClientToVerifierMs: 1.14   firstEchoRoundTripMs: 1.24
  echoRoundTripMs: n=50 min 0.29 median 0.36 max 1.24
  record: state closed, end peer_closed, bytes {toVerifier: 50, fromVerifier: 50}
via direct (control):
  parseSwitchingProtocols: true   requestTo101Ms: 8.18
  firstByteClientToVerifierMs: 0.31   firstEchoRoundTripMs: 0.33
  echoRoundTripMs: n=50 min 0.22 median 0.29 max 0.76
```

The Verifier speaking first (`greet`: 8 bytes written at accept, before the `101` exists):

```
via caddy:  greetingAfter101Ms: 0.27   greetingVerifierWriteToClientMs: 1.68
via direct: greetingAfter101Ms: 0.14   greetingVerifierWriteToClientMs: 0.90
```

What these numbers are: observations of these runs on loopback, measured at the two ends (the client and the
Verifier double, one clock). In them a single byte crossed Caddy in either direction in about a millisecond or
less, and the median one-byte round trip was 0.07 ms longer than without Caddy. They do not timestamp anything
inside Caddy: in particular they do not show when Caddy received a byte relative to the moment each side's `101`
was flushed (see F-3 for bytes sent before the `101`).

`parseSwitchingProtocols` is R's own check of the `101` (design 3.6): it accepts the head that comes through Caddy.
The head is not byte-identical to `switchingProtocolsHead` (F-5).

What the gateway received for the upgrade request (header names; values of the proxy's own):

```
Host, Authorization, Connection, Upgrade, Via, X-Forwarded-For, X-Forwarded-Host, X-Forwarded-Proto,
X-Router-Owner-Key, X-Router-Principal, X-Subetha-Session-Request, X-Test-Ip, Accept-Encoding
Host: witness.test  Connection: Upgrade  Upgrade: subetha-verifier-stream/1  Via: 1.1 Caddy
X-Forwarded-For: 127.0.0.1  X-Forwarded-Host: witness.test  X-Forwarded-Proto: https  Accept-Encoding: gzip
```

A client-supplied `X-Forwarded-For: 203.0.113.66` on this route reached the gateway as `X-Forwarded-For: 127.0.0.1`
only (replaced, not appended, as the template's comment says).

### 3. Refusals — PASS, with observations

`client.mts c3` (variant A). Every case was sent twice with the same bytes, directly and through Caddy. `parsed` is
R's `parseSessionError` of the answer.

Answered by the front, **status and body identical** through Caddy (`content-type` and `cache-control` too):

| Case | Answer (direct = through Caddy) | parsed |
|---|---|---|
| attach without `x-router-owner-key` | `401` `{"error":"unauthorized"}` | `unauthorized` |
| attach with a wrong owner key | `404` `{"error":"purchase_not_found"}` | `purchase_not_found` |
| attach with `Upgrade: websocket` | `426` `{"error":"upgrade_required"}` | `upgrade_required` |
| attach without `x-subetha-session-request` | `400` `{"error":"session_request_invalid"}` | `session_request_invalid` |
| session request without an Upgrade | `426` `{"error":"upgrade_required"}` | `upgrade_required` |
| view read, no session yet | `404` `{"error":"session_not_found"}` | `session_not_found` |
| second attach while the first is attached | `409` `{"error":"session_exists","view":{…"state":"attached"…}}` | `session_exists` |
| view read with a 10-byte body (`content-length: 10`) | `400` `{"error":"session_request_invalid"}` | `session_request_invalid` |

Through Caddy these answers also carry `Alt-Svc`, `Via: 1.1 Caddy` and `Date`. On the two `426` answers the
front's `upgrade: subetha-verifier-stream/1` response header is absent through Caddy (F-2).

Answered by Caddy itself (as the template intends; the front's own answer differs):

| Case | Direct to the front | Through Caddy | Did the gateway see the request? |
|---|---|---|---|
| `POST` to the session path | `404` `{"error":"not_found"}` | `404`, empty body | no |
| path with a leading-dot id; another case (`/V1/…`); a trailing segment | `404` `{"error":"not_found"}` | `404`, empty body | no |
| path with a query string | `400` `{"error":"session_request_invalid"}` | `404`, empty body | no |
| view read with a 2,048-byte body (`content-length: 2048`) | `400` `{"error":"session_request_invalid"}` | `413`, empty body | no |
| attach with a 2,048-byte body (`content-length: 2048`) | `400` `{"error":"session_request_invalid"}` | `413`, empty body | no |
| view read with a **chunked** 2,048-byte body | `400` `{"error":"session_request_invalid"}` | `413`, empty body | **yes**: the request head (with `Transfer-Encoding: chunked`) reached the gateway; the client still got Caddy's `413` |

So an empty `413` from Caddy does **not** prove that an oversized request was stopped before any upstream
contact: with a declared `Content-Length` over the limit it was (two cases), with a chunked body it was not (one
case). In all three the client was refused, and the front refuses a request with any body by itself.

One case that is refused directly and **not refused** through Caddy (F-3):

| Case | Direct to the front | Through Caddy |
|---|---|---|
| attach with 16 bytes sent in the same write, no `content-length` | `400` `{"error":"session_request_invalid"}` | `101`; the 16 bytes are delivered to the Verifier after the `101` (echoed back within 300 ms) |

### 4. Idle gaps, past 10 s and 30 s, up to the front's 180 s — PASS

`client.mts c4 28000` (variant B: the pushed template, no `stream_close_delay`). One byte and its echo every 28 s:

```
attached 2026-12-05T13:02:20.629Z
echo at     3 ms  round trip 0.54 ms
echo at  28003 ms  0.97      echo at  56006 ms  0.96      echo at  84048 ms  0.94
echo at 112091 ms  0.99      echo at 140134 ms  0.94      echo at 168176 ms  0.70
ended: clientSaw ["end@180002ms","close@180003ms"]
record: state closed, end {"reason":"deadline"}, attachedAtMs 1796475740628, endedAtMs 1796475920630  (180002 ms),
        bytes {toVerifier: 7, fromVerifier: 7}
gateway log: {"event":"session_end","state":"closed","reason":"deadline","toVerifier":7,"fromVerifier":7,"durationMs":180003}
Caddy access log: "bytes_read":7,"duration":180.008074887,"size":7,"status":101     (no error line)
```

Which side closed: the front. Its record says `deadline` (its own lifetime limit; a close from Caddy's side is
recorded `peer_closed`, as in check 5a and B), and the client received the FIN at 180,002 ms, the moment the front
ended the session. The global `read_header` / `read_body` timeouts (10 s) and `idle` (60 s) did not touch the
upgraded stream at gaps of 28 s. Gaps longer than 30 s cannot occur: the front ends an idle session at 30 s.

### 5. `caddy reload` with a stream attached (round 1; continued in B)

The reload command, of the isolated instance only (the live unit's own form: `--force`, an unchanged file):

```
<caddy> reload --config <scratch>/Caddyfile.<variant> --adapter caddyfile --address 127.0.0.1:2029 --force
```

**5a. No `stream_close_delay` (variant B): the stream is cut at once.**
`client.mts c5 Caddyfile.B 30000 6000:1`, one echo every 2 s:

```
echo at 3 ms, 2009 ms, 4013 ms
caddy reload at 6018 ms (force, exit 0, 35.79 ms)
ended: clientSaw ["end@6052ms","close@6053ms"]
record: state closed, end {"reason":"peer_closed"}, bytes {toVerifier: 3, fromVerifier: 3}, 6053 ms after the attach
```

**5b. With `stream_close_delay 200s` (variant C): the stream is kept and ends at the front's limit.**
`client.mts c5 Caddyfile.C 200000 6000:1,60000:1,120000:0`:

```
caddy reload at   6019 ms (force, exit 0)   next echo at   6056 ms, round trip 0.88 ms
caddy reload at  60030 ms (force, exit 0)   next echo at  60216 ms, round trip 0.66 ms
caddy reload at 120034 ms (no --force, exit 0; Caddy: "config is unchanged")   next echo at 120366 ms
90 echoes, the last at 178474 ms; round trip min 0.54 median 0.65 max 3.19 ms
ended: clientSaw ["end@180002ms","close@180003ms"]
record: state closed, end {"reason":"deadline"}, bytes {toVerifier: 90, fromVerifier: 90}, 180002 ms
Caddy access log: "bytes_read":90,"duration":180.008656027,"size":90,"status":101
```

The loaded value was read back from the isolated admin API: `"stream_close_delay":200000000000`. A reload without
`--force` of an unchanged file is a no-op (`config is unchanged`).

### 6. Volume: 2 MiB each way — PASS

`client.mts c6` (variant A). The client sends 2 MiB of random bytes while the Verifier double sends another 2 MiB:

```
clientSent       2097152 bytes  sha256 cc5f8dd3cf7436f3630784c40b6ad9ce2e883e9540ca835f1122c8da46cc541e
verifierReceived 2097152 bytes  sha256 cc5f8dd3cf7436f3630784c40b6ad9ce2e883e9540ca835f1122c8da46cc541e
verifierSent     2097152 bytes  sha256 bb1c364f032f595a255069115752c9d66a91e2a4d55c82083fa55c11e895c41d
clientReceived   2097152 bytes  sha256 bb1c364f032f595a255069115752c9d66a91e2a4d55c82083fa55c11e895c41d
intactUp: true  intactDown: true  both directions complete after 34.69 ms
record: state closed, end {"reason":"peer_closed"}, bytes {"toVerifier":2097152,"fromVerifier":2097152}
```

### 7. The access log and the filter (round 1; completed in C) — PASS

Variant A (the host's filter as it is today), `client.mts c7 A`, then a fixed-string search of the isolated Caddy's
log for the exact header value the client sent (731 characters):

```
session-request value occurrences in caddy.log: 1
owner-key value occurrences: 0
{"level":"info","logger":"http.log.access","msg":"handled request","request":{"remote_ip":"127.0.0.1",
 "client_ip":"127.0.0.1","proto":"HTTP/1.1","method":"GET","host":"witness.test",
 "headers":{"X-Subetha-Session-Request":["<731 chars>"],"X-Test-Ip":["198.51.100.90"],"Connection":["Upgrade"],
 "Upgrade":["subetha-verifier-stream/1"]}},"bytes_read":1,"duration":1.010546825,"size":1,"status":101,
 "resp_headers":{"Server":["Caddy"],"Alt-Svc":["h3=\":18443\"; ma=2592000"],"Upgrade":["subetha-verifier-stream/1"],
 "Connection":["Upgrade"],"X-Subetha-Session-Nonce":["d0c3fbe0c3fa97c6da42be0aea726579"]}}
```

So with today's filter the **whole session request is written to the log** wherever a request is logged, and the
nonce with it. The entry is written when the stream ends; `duration` is the stream's length and `bytes_read` /
`size` are the bytes each way. The URI (the payment id), `Authorization`, the owner key and the principal are
already removed.

With `request>headers>X-Subetha-Session-Request delete` (variant B, loaded by a reload): 0 occurrences of the
value, no `X-Subetha-Session-Request` key; the nonce still logged. With variant C's filter and the gateway
stopped, an attach carrying marker values in the four sensitive request headers gave `502` and one
`http.log.error` entry with the request headers `Connection`, `Accept`, `User-Agent`, `Upgrade` only (0 markers
in the log).

### 8. The pinned real binary's full session through Caddy — NOT RUN

Not attempted, as instructed: it needs a Router and the pinned binary with a fixture provider, and belongs to E2
(integration) and F1 (the proxy check on the host's own Caddy).

## A. A client that leaves before the `101`, through Caddy — PASS

The question: the front watches its **Caddy-facing** socket; if Caddy hid a client that has gone, the gateway
could publish the claim and consume the Verifier's single accept for nobody.

Commands (variant T, the template as it now is): `client.mts a caddy 3`, then the control `client.mts a direct 3`.
Each run: a new purchase; the attach is sent; then

- phase **auth**: the purchase's facts read is held (`FrontHarness.factsWait`, as the test "a client that closes
  gracefully (FIN) while authentication is pending" does). Once the read has started the client leaves; the hold
  is kept for 3 s more, then released;
- phase **dial**: the dial's hand-over is held (`FrontHarness.dialHold`): the claim is published and the Verifier
  double has accepted, but the gateway does not have the socket yet. The client leaves; the hold is kept for 1 s
  more (the dial timeout is 2 s), then released;
- the client leaves by **FIN** (`end()`: through Caddy a TLS close_notify and a FIN, the read side kept open) or
  by **reset** (`resetAndDestroy()` on the TCP socket);
- afterwards: the session record file, the Verifier double's accepts and bytes, the gateway's load, the view read,
  and a **second attach for the same purchase** with a new signed request, over the same path.

Three runs per case; the three agreed in every case, so one row each:

| Phase | Client leaves by | Path | Front saw it after | Claim (record) published | Verifier accepts | Bytes forwarded | Record | Load after | View read | Second attach |
|---|---|---|---|---|---|---|---|---|---|---|
| auth | FIN | **Caddy** | 0–1 ms (end), 0–2 ms (close) | **no** | **0** | 0 | none | pending 0, sessions 0 | `404 session_not_found` | **`101`** |
| auth | FIN | direct | 0 ms (end), 0–1 ms (close) | no | 0 | 0 | none | 0, 0 | `404 session_not_found` | `101` |
| auth | reset | **Caddy** | 0–1 ms (end and close) | **no** | **0** | 0 | none | 0, 0 | `404 session_not_found` | **`101`** |
| auth | reset | direct | 0–1 ms (close) | no | 0 | 0 | none | 0, 0 | `404 session_not_found` | `101` |
| dial | FIN | **Caddy** | 0–1 ms | yes | 1 | 0 | `closed`, `peer_closed`, bytes 0 / 0 | 0, 0 | `200`, `closed` | `409 session_exists` |
| dial | FIN | direct | 0 ms | yes | 1 | 0 | `closed`, `peer_closed`, bytes 0 / 0 | 0, 0 | `200`, `closed` | `409 session_exists` |
| dial | reset | **Caddy** | 0 ms | yes | 1 | 0 | `closed`, `peer_closed`, bytes 0 / 0 | 0, 0 | `200`, `closed` | `409 session_exists` |
| dial | reset | direct | 0 ms | yes | 1 | 0 | `closed`, `peer_closed`, bytes 0 / 0 | 0, 0 | `200`, `closed` | `409 session_exists` |

"Front saw it after" is the time from the client's `end()` / reset to the `end` / `close` event on the front's own
socket of that upgrade request (one clock, both processes on the host). In every run the front had seen the
disconnect long before the hold was released (3 s or 1 s later). After the release the gateway settled in 2–4 ms
(auth) and 8–9 ms (dial); the dial-phase records lived 1.11–1.13 s (the hold).

One excerpt per phase, through Caddy:

```
{"via":"caddy","phase":"auth","how":"fin","rep":1,"frontSawWhileHeld":{"endMs":1,"closeMs":2},"releaseAtMs":3004,
 "settledAfterReleaseMs":4,"claimPublished":false,"record":null,"verifierAccepts":0,"dials":0,"verifierBytes":0,
 "load":{"pending":0,"sessions":0},"view":{"status":404,"error":"session_not_found"},
 "clientReceived":"HTTP/1.1 499 status code 499","clientEvents":["end@1ms","close@1ms"],"secondAttach":{"status":101}}
{"via":"caddy","phase":"dial","how":"rst","rep":1,"frontSawWhileHeld":{"endMs":0,"closeMs":0},"releaseAtMs":1002,
 "settledAfterReleaseMs":8,"claimPublished":true,"record":{"state":"closed","end":{"reason":"peer_closed"},
 "bytes":{"toVerifier":0,"fromVerifier":0},"attached":true,"lifetimeMs":1125},"verifierAccepts":1,"dials":1,
 "verifierBytes":0,"load":{"pending":0,"sessions":0},"view":{"status":200,"state":"closed"},
 "secondAttach":{"status":409,"error":"session_exists"}}
```

**Stated plainly.** "No consumed accept after a pre-101 disconnect" **holds through Caddy v2.11.9 with this site
block, for a client that leaves while authentication is pending**: Caddy closed its upstream connection within
2 ms of the client's FIN or reset, the front cancelled the attach, nothing was claimed or dialed, and the payer
attached afterwards. For a client that leaves **after the claim is published** (the dial window) the purchase's
single session is consumed, with zero bytes forwarded and capacity returned — the same with and without Caddy,
so this is the gateway's own rule (design 4.3), not something Caddy adds.

Also seen: to a client that only half-closes (FIN) before the `101`, Caddy answers `HTTP/1.1 499` and closes; it
logs the request with `"status":499`. Without Caddy such a client gets nothing. A client that half-closes its
write side is therefore treated as gone by Caddy as well as by the front.

Limits of A: loopback; the client left at two chosen moments (facts read in progress; dial held), not at every
step of 4.2 (for example during the record's publication, RT-21); holds of 3 s and 1 s. The Caddy documentation's
warning that a negative `flush_interval` keeps an upstream request alive after an early client disconnect did not
show on this route in these 12 runs (the route has `flush_interval -1`); a variant without that line was built and
validated but not run.

## B. Reload semantics and the emergency cutoff — RESULT

**B1 and B2, one timeline.** `client.mts b12`, starting under variant T; one echo every 2 s on each open stream;
both reloads **change** the configuration and are run without `--force`:

```
     104 ms  S1 attached (under T: stream_close_delay 200s)
   5 019 ms  caddy reload -> T30 (the delay changed to 30s)                     exit 0
  10 038 ms  S2 attached (under T30: stream_close_delay 30s; another payer)
  15 000 ms  caddy reload -> NOROUTE (the session matcher and handle removed)   exit 0
  20 056 ms  a new attach:    HTTP/1.1 404 Not Found, empty body (Caddy's catch-all)
  20 060 ms  a new view read: HTTP/1.1 404 Not Found, empty body
  45 033 ms  S2 ended: clientSaw end@45033ms; 18 echoes, the last at 44170 ms;
             record closed / peer_closed, bytes 18 / 18, lifetime 35000 ms
 180 104 ms  S1 ended: clientSaw end@180104ms; 90 echoes, the last at 178578 ms;
             record closed / deadline, bytes 90 / 90, lifetime 180005 ms
```

1. **A configuration-changing reload: the stream survives, under the delay of the configuration it was opened
   under.** S1 (opened under 200 s) was not affected by the new configuration's 30 s: it ran 175 s past that
   reload, to the front's own limit. S2 (opened under 30 s) was closed by Caddy 30.03 s after the reload that
   replaced its configuration — its own configuration's delay, counted from that reload.
2. **A reload that removes the session route: existing streams continue** (S1 to the front's limit, S2 to its
   30 s), **and new requests are refused** by Caddy's catch-all `404` with an empty body — the attach and the view
   read alike (the read is given up, as the template's header comment says of removing the route). R reads an
   empty `404` as `unknown`, not as `session_not_found` (reviewer's reading of `readSessionAnswer`).

**B3. A stream opened before `stream_close_delay` was installed.** NODELAY loaded, then
`client.mts c5 Caddyfile.T 20000 5000:0` (the reload that installs the delay; a changed file, no `--force`):

```
echo at 3 ms, 2008 ms, 4013 ms
caddy reload -> T at 5015 ms (exit 0, 36.28 ms)
ended: clientSaw ["end@5049ms","close@5050ms"]
record: state closed, end {"reason":"peer_closed"}, bytes {toVerifier: 3, fromVerifier: 3}, 5055 ms
```

3. **It is cut**, 34 ms after the reload. The first installation of the line does not protect streams that are
   attached at that moment.

**B4. Stopping the Caddy process.** Variant T (delay 200 s, read back from the admin API), `client.mts stop`:
SIGTERM to the isolated instance's own pid with a stream attached:

```
SIGTERM at 5008 ms (5 echoes before)
clientSaw ["end@5012ms","close@5013ms"]      process gone at 5034 ms
record: state closed, end {"reason":"peer_closed"}, bytes {toVerifier: 5, fromVerifier: 5}, lifetime 5016 ms
gateway load after: pending 0, sessions 0
Caddy: "shutting down apps, then terminating" … "shutdown complete","exit_code":0
```

4. **What cuts existing streams at once is stopping the Caddy process**: 4 ms after the signal, the 200 s delay
   notwithstanding. The session is recorded `closed` / `peer_closed` with the bytes forwarded so far, and its
   capacity is returned; like every ended session it is the purchase's one session (a later attach gets
   `409 session_exists`, as in A). A reload — forced, changing the delay, or removing the route — is **not** an
   emergency cutoff once the delay is in place.

What "a reload is safe" means after these runs, and no more than this: with `stream_close_delay 200s` already
loaded **when a stream is opened**, that stream was not interrupted by forced reloads of an unchanged file (two,
check 5b), by a reload changing the delay, or by a reload removing its route (B1, B2), and ended at the front's
180 s limit. Not covered: streams attached when the line is first loaded (they are cut, B3); a stop or restart of
the process (cut, B4); a delay shorter than the session lifetime (the stream is cut when it runs out, S2). The
runbook's drain before planned maintenance is not replaced by any of this.

## C. Log filter with the nonce line — PASS

Variant T's filter has both lines, side by side:

```
request>headers>X-Subetha-Session-Request delete
resp_headers>X-Subetha-Session-Nonce delete
```

`client.mts c7 C`, then fixed-string searches of the isolated Caddy's log for the exact values of that attach:

```
session-request value occurrences: 0
nonce value occurrences: 0
owner-key value occurrences: 0
lines naming X-Subetha-Session-Nonce or X-Subetha-Session-Request: 0
{"level":"info","logger":"http.log.access","msg":"handled request","request":{…"headers":{"X-Test-Ip":["198.51.100.82"],
 "Connection":["Upgrade"],"Upgrade":["subetha-verifier-stream/1"]}},"bytes_read":1,"duration":1.016548043,"size":1,
 "status":101,"resp_headers":{"Alt-Svc":["h3=\":18443\"; ma=2592000"],"Upgrade":["subetha-verifier-stream/1"],
 "Connection":["Upgrade"],"Server":["Caddy"]}}
```

The error log, with the gateway stopped and marker values in the four sensitive request headers:

```
upstream down: 502
{"level":"error","logger":"http.log.error","msg":"dial tcp 127.0.0.1:18610: connect: connection refused",
 "request":{…"headers":{"Connection":["Upgrade"],"Accept":["*/*"],"Upgrade":["subetha-verifier-stream/1"],
 "User-Agent":["curl/8.21.0"]}…}
needles in log: 0        x-subetha-session in log: 0
```

Over the whole of round 2 (the 24 attaches of A through Caddy, the streams of B, the `499` entries) the log holds no
line naming either header. `http.log.error` entries carry the request's headers whether or not a site has a `log`
directive, so both lines belong in the host's filter **before** the route is added.

## Observations

- **F-2 (wire detail).** On `426 upgrade_required` the response header `Upgrade: subetha-verifier-stream/1`
  (design 3.4) does not reach the client through Caddy (absent in both `426` cases of check 3; present when the
  front is reached directly). Status and body are unchanged.
- **F-3 (behaviour differs behind Caddy).** Bytes a client sends together with the upgrade request are refused
  `400` by the front when it is reached directly. Through Caddy the front never sees them early: Caddy holds them
  until the gateway's `101` and then delivers them as the first stream bytes. The front's "bytes before the `101`"
  rule (design 3.2, 4.2) is therefore not enforced behind Caddy. This is about early **bytes** only; an early
  **disconnect** is section A, and there the front did see the client leave.
- **F-4 (as the template says).** Requests the matcher does not accept (another method, another case, a query
  string, a bad id) are answered by Caddy with an empty `404`, and a body over 1 KiB with an empty `413`; the
  front's JSON answers for these cases are not seen by a client behind Caddy. The chunked case reached the gateway
  all the same (check 3).
- **F-5 (wire detail).** The `101` head through Caddy has the three required headers once each, plus `Alt-Svc`,
  `Server` and `Date`, in another order and with canonical header-name case (`X-Subetha-Session-Nonce`).
- **F-6 (cosmetic).** `header_up X-Forwarded-For {remote_host}` logs "Unnecessary header_up X-Forwarded-For" at
  load, once per gateway route. The effect is still what the comment says: a client's own value was replaced.
- **F-7 (order of rollout).** The host's filter has neither the `X-Subetha-Session-Request` line nor the nonce
  line today, and the error log is affected as well as an access log (checks 7 and C).

On F-2, F-4 and F-5 the reviewer checked the requester's parsers against these observations (review 1, by code
inspection; not run here beyond `parseSwitchingProtocols` and `parseSessionError` in checks 2 and 3):
`parseSwitchingProtocols` accepts other header-name case and order and additional headers, and still requires the
three protocol headers exactly once with the right token and nonce; `readSessionAnswer` does not need an `Upgrade`
header on `426`; Caddy's empty `404` and `413` are `unknown` to R, not an authoritative `session_not_found`.

## Not shown

- The pinned real binary's full session through Caddy (check 8; E2 / F1).
- The host's **own** Caddy instance, its ACME certificate, port 443 and a public network path: this was a second
  process of the same binary on loopback. F1 repeats the checks there, including a configuration-changing reload
  with a stream attached.
- `witness/src/main.ts` behind Caddy (its use of `X-Forwarded-For` for the per-address limits); the gateway here
  was built by the test harness.
- A pre-101 disconnect at other moments than the two of section A; the same without `flush_interval -1`.
- Gaps longer than 28 s, more than two streams at a time, the 8 MiB byte cap.
- A restart of the Caddy unit (a stop was run, B4), and a reload or stop of the **live** instance.
- HTTP/2 or HTTP/3 clients for the attach (the attach is HTTP/1.1 by design; the client offered ALPN `http/1.1`
  only). Caddy advertises `Alt-Svc: h3` on every answer of the site.

## Cleanup and the live services

Nothing under the system configuration directory, the service directory or a deployment directory was written; no
unit was stopped, restarted or reloaded; no secret, token, env file or key was read. In both rounds the scratch
processes were stopped by their own pids and the scratch directory was listed and removed.

```
unit                     before round 1 (12:53 UTC)        after round 1 (13:10)   before round 2 (13:20)   after round 2 (13:27)
caddy                    active  MainPID=2151   since 2026-12-04 08:45:55     same            same             same  NRestarts=0
proof-of-call-live       active  MainPID=80310  since 2026-12-05 02:51:47     same            same             same  NRestarts=0
poc-router               active  MainPID=51590  since 2026-12-04 17:18:56     same            same             same  NRestarts=0
proof-of-call-worker     active  MainPID=75202  since 2026-12-05 00:42:06     same            same             same  NRestarts=0
proof-of-call-worker-01  active  MainPID=64696  since 2026-12-04 19:54:58     same            same             same  NRestarts=0

pgrep -a caddy   before and after each round: 2151 <caddy> run --environ --config <live Caddyfile>
                 during round 1: also 99263  <caddy> run --config <scratch>/Caddyfile.A --adapter caddyfile
                 during round 2: also 101287, then 101995 (after B4)  caddy run --config <scratch>/Caddyfile.T --adapter caddyfile
listeners on 18443, 18610, 18611, 2029, 18080 after each round: none.   demo site through the live Caddy after each round: 200
```

Round 2 kept everything inside the scratch directory: `TMPDIR` and the npm cache of its processes pointed into it
(the harness's data directory, the `tsx` cache and Node's compile cache were found there before removal), a search
for files newer than the scratch directory outside it found none, and no loop was left running.

Departures in round 1 from "work only inside the scratch directory", found and reported by this task:

- the test harness and `tsx` wrote into the system temporary directory (the harness's data directory and a
  compile cache, both created by the scratch gateway), and a mistyped start command left a 6-byte pid file in the
  home directory. All three were removed after their creation times were checked;
- `npm ci` added entries to the login user's existing npm cache (created earlier that day, before this task). It
  was left as it is;
- one wait loop of this task matched its own command line and kept running on the host for about four minutes; it
  was killed by its pid. It only ran `pgrep` and `sleep`.
