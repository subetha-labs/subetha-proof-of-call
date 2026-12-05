REQUEST_CHANGES

| Round-2 finding | Disposition |
|---|---|
| MUST: attached-count zero is insufficient | **Resolved.** Requires paused admission, zero pending admissions through authentication/dial, and zero active sessions. |
| MUST: nested drain reopens admission | **Resolved.** Persistent pause and stage `0` now cover intermediate restarts; purchases reopen last. |
| MUST: unchecked journal downgrade | **Resolved.** Failed verification now requires explicit backward compatibility before downgrade. |
| SHOULD: unsupported loss window/publication contract | **Resolved.** `withdraw`, deadline-based waiting, and residual exceptions are explicit. |
| SHOULD: missing resume after Caddy reload | **Resolved.** File removal and admission verification are explicit. |
| SHOULD: asset rollback violates catalogue invariant | **Resolved.** Drains purchases and removes catalogue entries and restrictions together. |

- **MUST — `live/DEPLOY.md:1011` — Rail rollback assumes a drain that the preceding procedure has ended.** “After ‘The asset off’ above” includes its item 4, which reopens service through step 8. The subsequent claim that no purchase remains in flight and rail removal/downgrade can occur “in the same drain” is therefore false. **Scenario:** a USDC purchase arrives after asset rollback reopens; following the rail rollback’s claimed existing drain and restarting the Router loses its in-memory handover. This conflicts with “Before every Router restart.” **Fix:** perform optional rail removal/downgrade before asset rollback’s reopening step, or explicitly require a fresh complete Router drain after reopening.

- **SHOULD — `live/DEPLOY.md:717` — The content-sensitive trigger lacks an atomic-write instruction.** **Scenario:** implementing “write `withdraw`” with ordinary shell redirection creates an empty file before writing its contents. Because empty means `pause`, an eligible paid attach can be refused during that interval, before the intended deadline wait. **Fix:** specify writing the complete content to an operator-controlled temporary file in the same directory, then atomically renaming it onto the configured path; use this for both transitions.

- **SHOULD — `live/DEPLOY.md:769` — The universal reload recipe conflicts with procedures retaining an existing pause.** It says every reload runs `withdraw` → wait → `pause` → reload → remove file, whereas lines 359–360 and 543–546 require keeping `pause` through intermediate reloads. **Scenario:** an operator applying the generic recipe inside a longer maintenance procedure changes or removes a pause that the enclosing procedure still requires. **Fix:** explicitly distinguish standalone reloads from reloads inside an already-drained procedure: preserve an existing `pause`, verify drain-complete, and resume only at the enclosing procedure’s final step.

Reviewed all six changed files. The catalogue/template suite passed **6 tests**; `git diff --check` passed. No files changed. The disclosed delayed-client/direct-caller windows and pending B2 implementation are not blockers in this review.

Could not verify: B2 runtime behavior, B3/F1 host evidence, Caddy adaptation or stream preservation, deployed Router configuration/journal compatibility, or paid acceptance runs. The supplied B2 addition was treated as authoritative.
