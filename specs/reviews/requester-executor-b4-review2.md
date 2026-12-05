REQUEST_CHANGES

Round-1 disposition:

| Finding | Status |
|---|---|
| MUST: admission-stop-and-drain | **Partly resolved.** Dependency and disruptive fallback are explicit; drain sequencing remains unsafe below. |
| MUST: select newly built Router | **Resolved.** Directory changes, daemon reload and running-build checks are explicit. |
| MUST: restricted catalogue installed too early | **Resolved.** Initial installation excludes zUSDC entries. |
| SHOULD: circular Caddy prerequisite | **Resolved.** Commissioning precedes acceptance readiness. |
| SHOULD: future behavior presented as established | **Resolved.** Runbook and env example explicitly identify pending integration requirements. |
| SHOULD: Caddy assertions overclaim safety | **Resolved.** Clearly labeled template checks; B3/F1 supply runtime evidence. |
| NIT: bidirectional buffering claim | **Resolved.** Comment now describes response flushing only. |

Remaining findings:

- **MUST — `live/DEPLOY.md:667` — Attached-count zero is not a complete drain.** The preceding step expressly permits in-progress attaches to continue. Authentication can still be pending while both attached-count observations return zero; restarting then interrupts that admitted work. **Fix:** require a confirmed admission barrier and zero pending admitted attaches **and** zero active sessions. B2 must expose this drain-complete condition, including work before a session record or capacity allocation exists; test stopping during authentication and dial.

- **MUST — `live/DEPLOY.md:864` — The nested drain re-enables session admission.** “Before every Router restart” restarts with only `LIVE_DISABLED=1` and `WITNESS_ENABLED=0`. The runtime stop is lost, the requester-executor stage remains enabled, and purchases remain exposed until the subsequent Caddy reload. A new attach can therefore be cut by that reload. Reopening purchases before the final live-service restart repeats the risk. The older witness rollback also remains unsafe when followed directly. **Fix:** preserve the session-admission stop across every intermediate restart, explicitly disable the mode while paused, and restore purchase admission last. Update the shared Router-drain and witness-rollback procedures to apply these rules whenever requester-executor sessions are possible.

- **MUST — `live/DEPLOY.md:885` — Failed verification permits an unchecked journal downgrade.** The new Router has already started against the journal, but this branch immediately restarts the old build. It omits the compatibility prerequisite correctly required at line 918. **Scenario:** the newer process writes journal data the old build cannot read. **Fix:** apply the same explicit backward-compatibility gate here; otherwise keep purchases closed and retain the new build for diagnosis.

- **SHOULD — `live/DEPLOY.md:672` — The residual loss is disclosed, but “the few seconds” is unsupported.** Preparation, authentication and delayed clients can extend it. Moreover, the stated B2 admission-stop contract does not establish that the description withdraws the capability, so description checks alone do not prevent purchases *after* the stop. **Fix:** remove the duration claim and specify capability publication during maintenance. For planned maintenance, first stop new purchases, let already-accepted purchase requests settle, keep session admission open through the resulting purchases’ actual attach eligibility/deadlines, then stop admission and drain pending/active sessions. Use observed deadlines or a verified maximum, not a guessed credential lifetime. A Caddy-only purchase stop requires proven stream-preserving reload behavior; otherwise use a runtime Router/gateway purchase gate. This mitigates maintenance-induced loss without promising delayed clients eventual success.

- **SHOULD — `live/DEPLOY.md:669` — Caddy-only reload has no admission-resume step.** Reloading Caddy does not restart the gateway, so its runtime admission stop remains set. **Fix:** require B2’s documented resume operation and verify admission afterward, or explicitly retain the pause.

- **SHOULD — `live/DEPLOY.md:914` — Asset rollback contradicts the newly stated catalogue/settings invariant.** It keeps restricted profile IDs after deleting their catalogue entries, while lines 898–899 say that configuration is malformed. **Scenario:** an asset-only rollback could make other capabilities unavailable under the documented validation rule. **Fix:** settle the integration contract explicitly: either permit restrictions for withdrawn profiles while enforcing old purchases, or drain those purchases before removing entries and corresponding restrictions together.

No new secret values or personal identities found. Provider IDs remain placeholders; dedicated token isolation remains explicit. All six changed files belong to B4; the additional untracked item is a `node_modules` symlink.

Validation: **6 tests passed** with `--configLoader runner`; `git diff --check` passed. No files changed.

Could not verify: the coordinator’s B2 brief addition is absent from this checkout, so I treated your supplied description as authoritative. Also unverified: B2 runtime behavior, Caddy adaptation/reloads and installed filtering, Router configuration and journal compatibility, host deployment, and paid acceptance runs.
