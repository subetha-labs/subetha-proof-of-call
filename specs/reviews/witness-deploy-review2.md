<!-- Witness deployment preparation (lane I), independent review round 2: Codex CLI, gpt-6-astra, read-only,
2026-12-05, on the round-1 fixes (prompt: witness-deploy-review-prompt.md plus a round-2 note listing the fixes).
Verbatim output (local paths in links made repository-relative). Both findings applied afterwards: the verified run's
paid gate and the agent's gated planCall refuse with lab_unavailable once the scheduler is fenced (regression tests in
tests/witness/live-binding.test.ts); the Router-restart prerequisite in live/DEPLOY.md is now an applied and
confirmed pause, then drain, then restart. Not re-reviewed (one re-review was allowed). -->

VERDICT: REVISE

1. **must** — [live/src/service.ts:756](../../live/src/service.ts): **A fence after reservation can still allow a new payment.** A verified run reserves capacity, then awaits `mandate` and `task`. If the witness fences during either step, `beforePaidStep` checks stopping and budget state but never checks `lab.fenced`. The run therefore purchases, then predictably fails at `runLab`. Agent calls have a similar window between `paceCall` and `planCall`, including the awaited ledger read.
   
   Fix: check the fence immediately before invoking the payment-capable `planCall` on both paths, returning `lab_unavailable` and releasing the reservation through cleanup. Add regression tests that fence during scenario preparation and during the agent’s pre-payment ledger read; assert no purchase occurs.

2. **must** — [live/DEPLOY.md:333](../../live/DEPLOY.md): **The Router restart prerequisite still permits an admission race.** “Or at least no run in progress, an empty queue and no open agent task” is an observation, not a pause. The public demo remains able to accept and purchase after that check—even while the operator waits for previous deadlines—so restarting can still destroy a newly purchased session’s hand-over.
   
   Fix: remove that alternative. Require an applied admission pause, confirm new paid requests are refused, drain existing work and wait for purchase deadlines, then restart the Router. Explicitly apply the witness environment change and Caddy reload before checking the drain.

The raw-URI Caddy matchers address the previous normalization issue: `orig_uri` uses the original request target, and `vars_regexp` supports the anchored expressions used here. No additional proxy-route escape was identified. [Caddy implementation](https://raw.githubusercontent.com/caddyserver/caddy/master/modules/caddyhttp/replacer.go), [matcher documentation](https://caddyserver.com/docs/caddyfile/matchers#vars_regexp).

Reviewed the changed deployment files, startup/containment/scheduler code, binding tests, and surrounding gateway, runner and agent-task code. TypeScript checking passed. Runtime tests were not run because they write temporary files under this read-only environment; Caddy/systemd validation remains outstanding. The worker implementation is absent from this checkout, so its actual listener and key-permission enforcement could not be independently checked.
