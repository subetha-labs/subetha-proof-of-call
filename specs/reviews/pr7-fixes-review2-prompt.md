Round 2 of an independent review. Your round-1 verdict on the PR #7 pre-freeze fixes was REVISE with:
- MUST store.ts:62 / service.ts:216: a post-rename fsync failure during acceptance or supply leaves a visible record
  whose retry is answered from the store without the brain launched / waiter woken. Mark the service unusable after an
  uncertain publication and trigger controlled shutdown/recovery; add service-level fault-injection tests.
- SHOULD service.ts:132 and timer callbacks: a store exception inside timers escapes and kills Node; route through the
  same explicit policy and test restart recovery.

The author's answer (diff below, full worker-service files in the working tree, read-only):
- Every service write goes through `WorkerService.put`; the first failure is fail-stop: `failed` is set, `stop()` runs,
  `deps.onFatal()` is called once, and every later tool call answers `worker_unavailable` (accept, next_action,
  supply_result, get_result; `authorized` refuses too). Timer callbacks catch the (already handled) throw; `finish`
  returns a rejected promise instead of throwing synchronously.
- `main.ts` wires `onFatal` to exit(1) (server closed, forced exit after 2 s); the unit has Restart=on-failure, the
  stale owner lock of the dead pid is taken over on start, and the restart rule recovers every task.
- New tests: acceptance and supply fault injection via `fsHooks.fsyncDir`, retry refused, restart recovery (restart
  answer signed; for the supply case, over the published supply). No subprocess test of exit(1) (main.ts only wires it).

Check that the MUST and SHOULD are resolved and that nothing new is broken. Answer: verdict line (APPROVE / REVISE),
then any findings labelled MUST / SHOULD / NIT with file:line and a concrete fix. Be concise. English.

----- DIFF (whole current diff of these three files against HEAD) -----
