Round 3 of an independent review of the worker-service fail-stop change. Round 2 verdict was REVISE with one SHOULD: store reads in timer callbacks (service.ts start() recovery timer, callApi supply timer, wall timer) and in finish() could still escape / throw synchronously; route through failStop, make finish() always reject, add timer fault-injection tests.

Author's answer: a guarded(work) helper wraps the store work of all three timer callbacks (any exception -> failStop, never uncaught; the waiter/wall promise still resolves); finish() does its sync read and closing write inside try -> failStop + Promise.reject; the read of the latest record inside finish's async part also fail-stops. New test: a store read failure at wall time -> onFatal once, worker_unavailable, restart recovers with the restart answer.

Check the SHOULD is resolved and nothing new is broken. Answer: verdict line (APPROVE / REVISE), then findings labelled MUST / SHOULD / NIT with file:line and a fix. Concise, English. Working tree is available read-only.

----- DIFF (current diff of the three files against HEAD) -----
