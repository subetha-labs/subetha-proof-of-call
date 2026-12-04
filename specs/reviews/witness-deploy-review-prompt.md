# Independent review: witness deployment preparation (lane I, T10 preparation)

You are reviewing a diff in the public repository `subetha-proof-of-call` (branch `task/witness-gateway`). Read-only.
The diff follows this prompt. You may read any file in the repository for context, in particular
`specs/witness-design.md` (sections 4.5, 4.6, 4.7, 5.3, 12, 14.1 C6/C9), `witness/src/*.ts`, `live/src/service.ts`,
`live/src/runner.ts`, `live/src/agent-tasks.ts`, `live/src/main.ts`, `live/DEPLOY.md`.

## What the change does

1. `live/src/main.ts`: when `WITNESS_PORT` is set, builds the witness gateway (`witness/src/main.ts` `witnessFromEnv`),
   runs its restart recovery (`gateway.start()`: cgroup containment check, owner lock, 5.3) BEFORE the live service
   starts any tool or listens, mounts `witnessHandler` on a second loopback listener (`startWitnessServer`, which also
   starts `startMaintenance`), and on SIGTERM stops witness admission and drains its executions while the listener
   stays open.
2. `live/src/service.ts`: binds the live demo's lab step to the gateway's shared `FifoScheduler` (design 4.5, D1-A):
   a verified run takes a scheduler ticket (`reserve("live")`) before its paid step (waiting unpaid while full; woken
   by `whenCapacity`), runs its `work` step as a scheduler job (`runLab`), releases the ticket when the step ends or,
   at the latest, when the run/job ends (`#drain`). Agent tasks: `paceCall` takes the ticket; `labGatedAgentSteps`
   runs `workCall` through `runLab`. A fenced scheduler (fatal witness stop) makes new paid steps refuse with
   `lab_unavailable` and a queued lab step fail instead of hanging.
3. `witness/src/scheduler.ts`: `whenCapacity()` wake-up on release and fence.
4. `live/deploy/*`: systemd unit for the live service + witness (LimitCORE=0, ReadWritePaths for the witness data
   dir, RuntimeDirectory=proof-of-call-witness with RuntimeDirectoryPreserve=restart, KillMode=mixed kept); a separate
   unit for the worker service (own user, no Router/payment env, model key from an env file); env examples; the Router
   env addition `ROUTER_PRIVATE_FACTS_PORT`; a Caddy site block for `witness.subethalabs.com`.
5. `live/DEPLOY.md`: the witness rollout runbook (owner go-ahead marked on every host-changing step) and rollback.
6. `tests/witness/live-binding.test.ts`: tests for the binding.

Nothing was deployed; the Caddy and unit files were not validated with `caddy validate` / `systemd-analyze` (not
available locally).

## Review focus (in this order)

1. **Exposure of internal ports.** Can anything reach the Router's facts-only listener (`ROUTER_PRIVATE_FACTS_PORT`,
   8511), an `/internal/...` path, the Router's other routes, the live service's 8600 through the witness site, or the
   gateway/worker ports directly? Are listeners loopback-only? Is any secret or bearer value (owner key, final order,
   tokens, model key) put into a file, log or argument where it should not be?
2. **Caddy path allowlist.** Exactly: gateway `/v1/witness`, `/v1/execution-slots`, `/v1/executions`,
   `/v1/executions/*`; Router `POST /v1/private/quotes`, `POST /v1/private/purchases`,
   `POST /v1/private/purchases/{id}/attest`, `GET /v1/private/purchases/{id}/record`, `GET /v1/purchases/{id}`;
   worker `/worker/mcp` → `/mcp`; everything else 404. Check matcher semantics (named matcher AND/OR rules, `path`
   case-insensitivity, `path_regexp` anchoring, path traversal / dot segments / percent-encoding, method restrictions,
   handle ordering, the catch-all), body-size limits vs each service's own limits, X-Forwarded-For handling, and the
   log-filter additions. Is the Caddyfile syntactically valid for Caddy v2?
3. **Unit hardening.** The live unit's witness additions against design 4.6 (tmpfs runtime dir, preserve on restart,
   cleared on stop; core dumps off; cgroup containment with KillMode=mixed; ProtectControlGroups and the cgroup.procs
   read; ProtectSystem=strict with RuntimeDirectory). The worker unit: privileges, filesystem, env separation (K-7),
   key file permissions vs the worker's `identity_key_file_mode_must_be_0600` check.
4. **Scheduler binding correctness.** Can a demo lab step and a witness job ever run at the same time? Can a live run
   pay without holding capacity? Can a ticket leak (never released) or be double-released (releasing a witness
   ticket)? Deadlocks: live queue waiting for a ticket while the witness waits on the live service; shutdown
   (`service.stop`, `gateway.stop` → `stopAdmission` + `drain`); fence while queued or while running; agent-task
   paths (`paceCall` outside a job, a job that never reaches `workCall`). Startup ordering vs the containment check
   (the live service must not have spawned a tool before `gateway.start()`). Is existing live behaviour unchanged when
   `WITNESS_PORT` is unset?
5. **Rollback safety.** Does every rollback step preserve the Router journal, the witness execution store and the
   live budget? Is any step unsafe (e.g. a Router downgrade over a journal with new fields, a restart that loses an
   in-flight purchase, removing routes requesters still need)? Is every host-changing step marked as needing the
   owner's go-ahead?

## Output

A verdict line `VERDICT: APPROVE` or `VERDICT: REVISE`, then findings, each tagged **must** (incorrect, unsafe or
contradicts the design), **should** (meaningful improvement), or **nit**, with file and line, what is wrong and the
fix. Be concrete; do not restate the change.
