# Review request: lane U of variant D (`/hire` nested option + docs)

You are an independent reviewer. Read-only. Repository: subetha-proof-of-call, branch task/delegated-d-u (based on
origin/task/delegated-d). Read `specs/delegated-d.md` (sections 2.4 DU-1/DU-2, 3.2-3.5, 6 claims and non-claims) and
the diff below. You may read any file in the repository, and R1/R2 branches via `git show origin/task/delegated-d-r1:<path>`
and `origin/task/delegated-d-r2:<path>` (R1: `agents/requester/src/{hire,hire-ens,budget-tree,child-runner}.ts`;
R2: `agents/requester/src/child-verdict.ts`). These are NOT in this branch yet.

Scope of the change:
1. `/hire` nested option, OFF by default (`HIRE_DELEGATED_ENABLED`), in `live/src/hire.ts`: config, request checks
   (`delegated: true`), the root hire run through ONE adapter (`DelegatedRequester`: R1's `hireEns` with `delegation`;
   R2's `decideDelegatedTaskVerdict`), loaded at start via computed-specifier dynamic imports (TODO to make static after
   R1/R2 merge); settlement over sub-worker ledgers; the tree view (`delegatedView`), the no-JS view, and the page
   (`live/public/hire.{html,js}`, `style.css`). ENS text and worker text are attacker-controlled.
2. Docs: README, docs/SUBMISSION.md, docs/ARCHITECTURE.md "Sub-workers (variant D)" marked "being finished".
3. Tests: `tests/hire-page/delegated-hire.test.ts` (doubles).

Check especially:
- Spending safety: reservation covers everything the tree can spend; settlement counts children ledgers; nothing
  changes the default (non-nested) path; no paid step bypasses the desk's gated router (paid gate, quote pacing) in
  the adapter (child ports built from `input.deps`).
- Correctness of the adapter against R1/R2's actual signatures (ensHireSeam deps, childPortsOf, rootTermsOf,
  BudgetTree.open, hireEns options.delegation, decideDelegatedTaskVerdict input).
- Escaping / injection on server views, noscript HTML and page JS; links only of checked shape; no path built from
  untrusted ids.
- Docs claims vs section 6 (no overclaim; "being finished" clear; non-custodial; no delegated spending; one level;
  future work one line each).

Answer with: verdict APPROVE or REVISE; then findings, each tagged MUST / SHOULD / NIT, with file:line and a concrete fix.
Keep it concise.

## Diff
