# Independent review: enabling the credential handover on the hosted Router

You are in the SubEtha Router repository root (branch `task/handover-hosted-enable`, based on `origin/main` which already contains the credential handover core, PR #232). Read-only. Review the actual code, not this summary.

This change turns the handover entry on for the **public hosted testnet Router**, zUSDC only. It will be deployed to a live public service within hours, so regressions to existing public behaviour matter most.

Read: `docs/handover-hosted-enable.md` (requirements + design of this change), `docs/credential-handover-design.md`, `docs/DEPLOY.md` §2i and §2j, `docs/hosted-exact-enable-design.md` (the precedent).

Changed: `tools/remote-mcp-config.ts` (`HOSTED_HANDOVER`, switch env `SUBETHA_HANDOVER`, `hostedHandoverOf`, `hostedHandoverConfigOf`), `tools/remote-mcp.ts` (host option, plan field, proxy wiring), `src/mcp/x402-proxy.ts` (forwarding rule for `/x402/v1/handover...`), `src/main.ts` (handover `resource.url` base uses the public entry origin), tests and fixtures. The diff follows.

## Check, in priority order

1. Existing public behaviour unchanged when the handover is off or absent: generated config and plan byte-identical, existing proxy forwarding of `/x402/v1/routes/{id}/resource` unchanged, MCP ingress unchanged, startup cannot newly fail for an existing deployment (env file without `SUBETHA_HANDOVER`, existing journal with no handover rows).
2. The stop switch: `SUBETHA_HANDOVER=off` removes both the config section and the proxy rule; any other/garbage value; default when unset — is the default what the two-step swap in the doc assumes? Can the entry be half-on (proxy forwards but Router has no entry, or the reverse) and is that state safe?
3. The proxy rule: path shape validation (pay value set, 64 lowercase hex order, base64url target, length caps, no traversal/encoding tricks, query strings, trailing segments), methods, which request headers are forwarded and which response headers are returned (the standard x402 client needs the payment-required / payment-response headers; nothing internal must leak), rate and concurrency limits separate from the routes lane so handover traffic cannot starve the existing route or the MCP, body limits, timeouts. No log line, error body or diagnostic may contain the path (it carries the buyer's order value) — check every log call reachable from the rule.
4. The hosted config values against `src/config.ts` parsing and the handover core: budget buckets for both legs (zUSDC in, USDC out), limits incl. `maxUnsettledPromotionsPerDay`, deadlines vs the `subetha-exact` adapter's own deadlines, `vaultDir` under the persisted volume and its permissions when created by uid 10001, fee, max upstream amount. Sharing of the `subetha-exact` order limits with the existing hosted static zUSDC route: can handover traffic exhaust the static route's lifetime/ unresolved limits, and is that bounded as the doc claims?
5. The `src/main.ts` change of the `resource.url` base: does the 402's resource URL equal the URL the buyer actually requested through the public origin (the standard client resends the same URL; the `subetha-exact` credential binds to the resource)? Any effect on non-hosted compositions and on the already-merged tests?
6. Abuse on a public endpoint: unauthenticated callers can make the Router fetch arbitrary upstream URLs (unpaid read) — is the existing guarded transport / deny list / per-host lease applied on this path in the hosted composition; can a caller name the Router's own public host or internal addresses; cost per unauthenticated request (Coordinator order creation per 402?) and whether the limits bound it.
7. Rollback: what an image without the handover code does with a journal containing handover rows; is the doc's rule correct and sufficient.
8. Tests that cannot fail or assert the wrong thing.

Known and accepted (do not report): hosted USDC handover is off (needs a dedicated recipient key); POST/MPP/Solana upstreams out of scope; upstream URL is persisted in the journal by design.

## Output

English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Then findings as `must` (blocks deploying to the public Router), `should`, `nit`, each with file and line, a concrete scenario and the smallest fix. One line for each area you checked and found clean. No padding.

---

## Diff

