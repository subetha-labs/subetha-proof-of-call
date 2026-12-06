REQUEST_CHANGES

The evidence supports **raw Upgrade compatibility; no WebSocket fallback is warranted**. It demonstrates prompt bidirectional forwarding, 180-second lifetime, intact volume transfer, and reload survival with the proposed setting. With check 8 explicitly reassigned to E2/F1, its absence does not invalidate that compatibility result. It does not yet establish rollout readiness.

1. **MUST — F-3: distinguish early bytes from early disconnects. Owner: design text, F1 checklist; B-lane if testing exposes a defect.**

   Caddy buffering early bytes does not demonstrate an authentication bypass: authentication and durable claim still precede the Verifier connection. The requester opens its binary gate only after validating `101` (`transport-requester-executor.ts:722–740`). No C-lane fix is indicated for the early-byte observation.

   However, a requester can disconnect before `101` without sending early bytes. The front watches its **Caddy-facing socket**, and gateway cancellation checks depend on that observation. A hidden disconnect could consume a paid purchase’s single claim and Verifier accept without delivering a usable session. That is an availability and money-relevant consequence, although it does not establish double spending or unauthorized access. Caddy’s documentation explicitly warns that negative `flush_interval` does not cancel upstream requests on early client disconnect. [Caddy documentation](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

   Amend the design’s absolute claims to distinguish front-observed events from end-client events. Make delayed-authentication tests with client FIN and abrupt close through Caddy mandatory before paid rollout: record claims, accepts, forwarded bytes, terminal state, capacity release, and requester recovery. If the no-consumed-accept guarantee fails, resolve it through a tested B-lane change or an explicit design correction accepting that failure mode. “R never sends early bytes” does not resolve disconnect behavior.

2. **MUST — reload semantics and emergency cutoff. Owner: runbook, design text, F1 checklist.**

   `stream_close_delay 200s` is valid in this `reverse_proxy` block. It delays cleanup of streams belonging to the unloaded handler; it does not extend the gateway’s 180-second lifetime. The observed validation and reload tests support keeping the change. [Caddy v2.11.9 implementation](https://raw.githubusercontent.com/caddyserver/caddy/v2.11.9/modules/caddyhttp/reverseproxy/streaming.go)

   Reconcile the new comment saying the runbook “still drains” with `live/DEPLOY.md:829`, whose exception permits skipping that rule after a positive B3 result. State one unambiguous policy:
   
   - Planned maintenance retains the existing drain procedure.
   - Existing streams retain the **old configuration’s** delay. First installing the setting does not protect streams opened under the previous configuration.
   - Removing the route or changing the delay and reloading does **not** immediately terminate existing streams. Document a separate emergency termination procedure and its effect on paid sessions.
   
   F1 should test an actual configuration-changing reload with an attached stream, in addition to forced unchanged reloads. Replace the evidence’s blanket “reload is safe” wording with the narrower observed result.

3. **MUST — F-7: log protection before exposure. Owner: runbook, B-lane template, F1 checklist.**

   Install the session-request deletion filter **before enabling the route**, and verify it against both access and `http.log.error` entries. Disabling access logging alone is insufficient.

   The response nonce is not an owner credential, but logging its header value conflicts with the stated F-7 prohibition. Add `resp_headers>X-Subetha-Session-Nonce delete` and verify it, or explicitly revise the logging contract to permit this identifier. The current three request-header filters do not address it.

4. **MUST — sanitize the evidence. Owner: B-lane evidence author.**

   I found no apparent credential, session signature, real public/private host IP, or workstation path. Loopback and documentation-range addresses are distinguishable from host-identifying addresses.

   The literal “no local absolute paths” requirement is nevertheless violated by `/usr/bin/caddy`, `/etc/caddy/Caddyfile`, `/tmp/tsx-1000`, and other absolute paths. Replace them with named placeholders while preserving command meaning.

5. **SHOULD — F-2, F-4, F-5 and check 3: document edge responses; no requester change required. Owner: design text, F1 checklist.**

   Code inspection confirms:
   
   - `parseSwitchingProtocols` accepts header-name case/order changes and additional headers within its bounds; it still requires the three protocol headers exactly once and the correct token/nonce.
   - `readSessionAnswer` does not require an `Upgrade` header on `426`; the preserved JSON response remains recognizable.
   - Empty Caddy `404` and `413` responses become **unknown**, not authoritative `session_not_found`. The transport stops the unopened supervisor and consults the authenticated session view; it does not retry merely because it saw HTTP 404.

   These are acceptable proxy behaviors requiring contract clarification, not demonstrated C-lane defects. Preserve the chunked-body qualification: its request head reached the gateway, unlike the tested oversized Content-Length cases. Empty 413 alone does not prove every oversized-body request was stopped before upstream contact.

6. **SHOULD — tighten evidence claims. Owner: B-lane evidence author, design text.**

   Label the result “PASS: isolated Caddy transport compatibility; production acceptance pending.” Update the task brief’s check-8 ownership and stale design/template “not verified” wording. Describe first-byte latency and buffering conclusions as observations from these runs. The client echo observation does not independently timestamp when Caddy received early bytes relative to both sides’ `101` flushes. Also correct “Six smaller observations”: F-2 through F-7 are six, but that relationship should be explicit.

7. **NIT — F-6 is acceptable. Owner: B-lane.**

   The warning alone requires no change. Replacement of a supplied X-Forwarded-For value was observed. Retaining the explicit directive is reasonable; production `main.ts` address handling still needs F1 coverage.

Reviewed the evidence and Caddyfile diff, task/design requirements, front and gateway admission paths, protocol parsers, requester transport, and deployment runbook. No files changed; no tests executed.

I could not independently verify the reported host runs, scratch harness/scripts, cleanup, real-binary session, production listener/address handling, pre-101 disconnect propagation, stop/restart behavior, or expiry of the 200-second cleanup timer.
