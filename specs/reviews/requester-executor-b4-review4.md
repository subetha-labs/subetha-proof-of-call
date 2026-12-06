APPROVE

All three round-3 findings in `live/DEPLOY.md` are resolved:

- **MUST — rail rollback:** now occurs before reopening, or requires a fresh complete drain.
- **SHOULD — atomic writes:** both transitions explicitly require a same-directory temporary file and atomic rename.
- **SHOULD — nested reloads:** explicitly preserve the existing pause, verify drain-complete, and defer resumption to the enclosing procedure.

No defects introduced by these last edits found. `git diff --check` passed. No files changed.

Could not verify: pending B2 runtime behavior, B3/F1 host checks, Caddy stream behavior, deployed configuration or journal compatibility, or paid acceptance runs. Tests were not rerun.
