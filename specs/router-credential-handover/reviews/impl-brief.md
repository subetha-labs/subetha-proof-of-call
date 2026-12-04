# Writer brief (credential handover implementation)

You are the single writer for ONE task in this worktree:
`<router-repo>` (branch `task/credential-handover`, SubEtha Router, TypeScript, vitest).

Read first, in this order:
1. `docs/credential-handover-tasks.md` — find your task row; do exactly that task, nothing from later tasks.
2. `docs/credential-handover-design.md` — the sections your task row cites (D = this file).
3. `docs/credential-handover-requirements.md` — the FR/SR/AC your task row cites (R = this file).
4. The existing code you extend, and the existing tests next to it, to copy their style, helpers and fixtures.

Rules (hard):
- Touch only the files your task row lists (plus new test files for it). Do not edit docs, package.json, lockfiles, config goldens, CLAUDE.md, or other tasks' files. If you believe another file must change, STOP and say so in your report instead of editing it.
- Existing behaviour must not change except where the design says so. Existing tests must keep passing unmodified, unless the task row explicitly allows recording a difference; in that case change the test minimally and list every such change in your report with the reason.
- Code comments and identifiers follow the surrounding code (comments in this repo are Japanese; keep them short). No secrets, no network access to real services, no real keys. Tests use the repo's existing fakes/fixtures and loopback only.
- Do not run `npm install`/`npm ci` or change dependencies. `node_modules` is already installed.
- Do not commit, push, stage, or run any `git` command that changes state. Read-only `git diff`/`git status` is fine. Do not launch other agents.
- Never weaken a check to make a test pass. If a design statement cannot be implemented as written, STOP and report the exact conflict (file:line) instead of improvising.
- Bearer values (payment header values) and the buyer's order value must never be written to the journal, logs, diagnostics or projections (design sections 3, 6, 8).

Verification you must run before reporting (and report exact commands, exit codes and the pass/fail counts):
- `npm run types`
- `npx vitest run <your new test files> <the neighbouring existing test files for the code you touched>`
- The sabotage your task row names: make the named change, show the corresponding test fails, then revert it (confirm with `git diff --stat` that only intended files differ).

Known baseline (before any implementation): see `.claude_workflow/local/t0-types.log` and `.claude_workflow/local/t0-unit.log`. Failures already present there are not yours; do not try to fix them.

Report format (plain text, under 500 words): files changed/created with a one-line purpose each; what you verified with commands and counts; sabotage results; anything from the design you could not implement or had to interpret (with file:line); any existing test you had to change and why; open risks.
