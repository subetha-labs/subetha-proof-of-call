VERDICT: REVISE

- **must — [docs/handover-hosted-enable.md:75](<router-repo>/docs/handover-hosted-enable.md:75): Caddy error logging can expose the order value.** With the documented Caddy configuration, an ingress connection failure/reset produces a runtime error log containing the original request URI—even without access logging. That URI contains the bearer value used to retrieve the credential. Caddy 2.11.4 attaches the request to its [error logger](https://github.com/caddyserver/caddy/blob/v2.11.4/modules/caddyhttp/server.go#L321-L326), and its [request serializer includes the URI and headers](https://github.com/caddyserver/caddy/blob/v2.11.4/modules/caddyhttp/marshalers.go#L43-L50). **Smallest fix:** require runtime-log filtering of request URI and payment headers **before enabling handover**, rather than only when logging settings change. Verify with a canary request through Caddy while ingress is unavailable; inspect Caddy’s error output as well as application logs.

- **should — [tests/wire/handover-hosted-entry.test.ts:353](<router-repo>/tests/wire/handover-hosted-entry.test.ts:353): the stopped-host assertion does not prove “no orders created.”** It counts promotion/journal events; unpaid Coordinator orders live outside that journal. A regression that creates an order before returning 404 could pass. **Smallest fix:** snapshot Coordinator order-creation calls before the stopped requests and assert the count remains unchanged.

Clean/check results:

- **Existing behaviour:** off/omitted host option preserves generated config and plan; static-route forwarding and MCP dispatch remain unchanged. No new legacy-journal parsing dependency found when off.
- **Switch:** unset/empty/`on` enables the requested feature; `off` removes both layers; garbage fails planning. This matches the documented two-step swap. Normal hosted wiring cannot become half-on.
- **Proxy:** raw path validation, methods, body rejection, signature validation, header allowlists, response cap and timeout are sound. Application log/error paths inspected do not expose the order. Handover forwarding counters are separate from routes.
- **Configuration:** both asset buckets, fee, amount caps, promotion limit and deadlines are consistent with the core. Vault creation enforces ownership and 0700/0600; actual volume writability remains a deployment check.
- **Shared limits:** handover can exhaust the static route’s shared 300 lifetime creations and eight unresolved slots. The documentation accurately discloses this; separate proxy counters do not prevent that exhaustion.
- **Resource URL:** deliberately **does not equal the full requested URL**; it ends at `/handover/zusdc`. This follows the merged core design. The installed standard client resends its original request; adapter binding uses `routeBinding`, not this display URL. Canonical fallback remains intact.
- **Abuse controls:** guarded transport, dependency deny list, DNS/address checks and host/address leases apply. Own-public-host access remains possible as documented. New matching unpaid offers consume Coordinator creation capacity.
- **Rollback:** prohibiting pre-#232 images after activation is correct. Such images discard handover-specific fields/events; same-image `off` retains them and suppresses handover execution.

Reviewed all 11 changed files and relevant core, adapter, transport, ingress and deployment paths. `npm run types` and `git diff --check` passed. Runtime tests were not run under the read-only filesystem restriction. No files changed.
