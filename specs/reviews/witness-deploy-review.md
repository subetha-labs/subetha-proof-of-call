<!-- Witness deployment preparation (lane I): scheduler binding in the live service, gateway mount, unit / Caddy /
env files, rollout runbook. Independent review round 1: Codex CLI, gpt-6-astra, read-only, 2026-12-05, on the diff
against 3e38628 (prompt: witness-deploy-review-prompt.md). Verbatim output. All findings applied (4 must, 1 should);
see witness-deploy-review2.md. -->

VERDICT: REVISE

1. **must — `live/deploy/proof-of-call-live.service:19`: `tsx` conflicts with the containment check.**  
   On an uncached TypeScript load, `node --import tsx` starts a persistent esbuild subprocess before `gateway.start()`. That subprocess shares the unit’s cgroup, so the “only this PID” check rejects startup with `cgroup_not_alone`. I reproduced the active subprocess through Node’s diagnostic report; the installed esbuild implementation confirms its persistent service lifecycle. Run precompiled JavaScript without a runtime transpiler, and test a cold startup under the actual unit. Do not weaken containment by ignoring arbitrary child processes.

2. **must — `live/src/main.ts:194` and `live/src/main.ts:128`: failed startup still enables unsafe activity.**  
   A containment refusal, owner-lock refusal, or recovery exception is swallowed, after which live processing and `startWitnessServer()` proceed. The scheduler remains usable by live lab jobs, potentially alongside an uncontained executor. Additionally, `startWitnessServer()` starts maintenance: its hourly `evict()` writes records and deletes bundles even when this process never acquired the owner lock. Propagate startup failure and prevent both lab dispatch and mutating maintenance until containment, ownership, and recovery succeed. Add tests for containment failure, lock contention, and recovery exceptions.

3. **must — `live/deploy/witness.Caddyfile:90`: the worker allowlist accepts additional public paths.**  
   Caddy’s `path` matcher is case-insensitive and normalizes dot segments and escaping. Consequently, requests such as `/WORKER/MCP` and `/internal/../worker/mcp` match, then the rewrite converts them into a valid `/mcp` request. They do not receive the promised catch-all 404. Apply a case-sensitive, canonical-path check before routing; test uppercase, encoded separators, and dot segments with `curl --path-as-is`. Audit the other `path` matchers under the same policy. This finding concerns the exact allowlist; it does **not** demonstrate access to Router facts. [Caddy matcher semantics](https://caddyserver.com/docs/caddyfile/matchers#path)

4. **must — `live/DEPLOY.md:479`: Router rollback lacks a purchase-draining prerequisite.**  
   This step instructs a Router restart without ensuring that active purchases have finished. The runbook itself states that restarting loses the in-memory private-purchase handover. Even after witness traffic has drained, demo traffic remains enabled and can have an active purchase. Require pausing new paid admissions, draining existing purchases and queued paid work, and checking Router deadlines before every Router restart or downgrade. Preserve the existing prohibition on journal restoration.

5. **should — `live/deploy/witness.Caddyfile:37,55,94`: body limits use decimal units while documenting binary limits.**  
   `64KB`, `16KB`, and `256KB` are smaller than the corresponding service limits expressed in KiB, rejecting otherwise valid requests near the boundary. Use `64KiB`, `16KiB`, and `256KiB`, or exact byte counts, and test boundary sizes. [Caddy size parsing](https://caddyserver.com/docs/caddyfile/directives/request_body)

Reviewed the supplied deployment files, live binding and shutdown paths, scheduler, gateway startup/maintenance, HTTP listener, containment check, and relevant design sections. `npm run types` and `git diff --check` passed. Runtime tests requiring file writes were not run under the read-only restriction; Caddy/systemd validation remains outstanding. The worker-service implementation and external Router implementation are absent from this checkout, so their listener, credential, and identity-file checks could not be independently verified.
