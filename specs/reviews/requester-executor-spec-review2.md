REQUEST_CHANGES

Prior MUSTs: **(1) privacy closed; (2) containment partially closed; (3) recovery partially closed; (4) capacity closed, deadline sequencing incomplete; (5) spike gate closed for implementation**, with Caddy/deployment still gated. §2 and §6 now consistently disclose Router retention and worker access.

**MUST**

- **§5.5, T12a, RT-8a — prover containment remains unsafe.** “`executor-prove` runs under the same supervisor (**no gate needed**)” contradicts durable identity before work; the session supervisor has already exited. Replacement: “Each prove attempt uses a fresh gated supervisor. Persist its identity and increment the attempt counter durably before opening its gate. Recovery confirms that group empty before accessing or deleting output.” Also replace the restart-time identity heuristic: an unrelated reused PGID can predate the restarted requester. “Ambiguous group identity causes `cleanup_unconfirmed`; never signal a group based solely on its members predating R.”

- **§5.5 steps 7–9, recovery table — conflicting success/retry rules.** Step 9 calls “a closed stream” failure although §5.1 expects normal closure. Step 7 stops the supervisor on refusal but permits retry without rebuilding it. Replacement: “Normal stream closure alone is not failure; success requires executor exit 0, complete output, and group-empty confirmation. Before retry, confirm containment and restart preparation with a fresh supervisor/forwarder, retaining nonce and a durable retry count. Apply that bound across restarts.” Add normal-close and refusal→retry→success tests.

- **§5.4 step 12, T12b, RT-17 — deadline check precedes durable publication.** Publication/fsync can consume the remaining margin despite “immediately before the dial.” Replacement: “After durable publication, re-check signature expiry, credential/session margins and client liveness immediately before dialing. Failure retains the latch, records a terminal reason, and consumes zero accepts.” Test delayed publication.

- **§5.3–5.4, RT-1 — wire contract remains incomplete.** Replacement: “A1 freezes canonical JSON using `canonicalJson`, unpadded canonical base64url, encoded-header size, strict field/duplicate-header rules, path/body paymentId equality, view-read headers and 200 body, JSON error envelopes including conflict views, and unsupported Upgrade→426. The 101 includes `Connection: Upgrade`.” Existing §7 supplies signing-text newline rules; add byte-exact vectors for these wire cases.

- **§10.1 — ownership overlaps.** C owns `packages/toolkit/src/**` but D owns `packages/toolkit/README.md`—actually disjoint; however C’s unspecified supervisor “launcher” lacks an assigned path. Replacement: “Name the launcher and integration-harness paths explicitly before parallel implementation; each has exactly one lane owner.”

**SHOULD**

- **§5.4/§10.2:** Replace “Certain to pass Caddy” with “WebSocket passed the Node-proxy fixture; Caddy remains unverified.” E2 must satisfy RT-14’s actual local Router requirement, not merely recreate B0.

**NIT**

- **§16:** Update stale v1.1 review/dependency wording.

Code inspection confirmed `witness/src/router-facts.ts` preserves address, payer, status and deadlines; Router `src/core/private.ts:1212` checks principal plus ownerKey and returns those facts. No direct unauthenticated/foreign-owner accept bypass identified; shared-resource denial remains possible.

Reviewed spec and supporting code only; no modifications or tests run.
