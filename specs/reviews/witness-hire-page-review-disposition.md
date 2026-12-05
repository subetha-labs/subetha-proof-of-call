# T8 `/hire` page: independent review record

Reviewer: Codex CLI, model `gpt-6-astra` (`codex exec --sandbox read-only -m gpt-6-astra -`), prompt and diff piped
together. Raw outputs: `witness-hire-page-review.md` (round 1; local absolute paths in its links shortened to
repository paths, nothing else changed) and `witness-hire-page-review2.md` (round 2). Prompts: `*-prompt.md`.

## Round 1: REVISE (4 must, 3 should). All applied, none declined.

| Finding | Change |
|---|---|
| must: production `unknown` purchase answer counted as known (pause bypassed) | one mapping `signedPaymentOf()` for display and accounting; anything not definitely paid or refused is `uncertain` and feeds the pause |
| must: local no-call contrast never rendered its answer | `answer.present: true`, `calls: []`; the no-JavaScript view prints it |
| must: `unknown` / `paid_data_unavailable` shown as refused | same mapping (`paid_data_unavailable` is paid, `unknown` uncertain) |
| must: commitments presented as spending | `spending.committedAtomic` with a note; `summary.reservedCalls` / `paidCalls` (Router-confirmed) / `verifiedCalls`; page labels follow |
| should: the hire's own snapshot not shown | "ENS records this hire used" in the run section |
| should: catalogue stampede, checks after the fetch | one in-flight refresh; busy and rate checks before and after the catalogue read; running views rebuilt at most once a second |
| should: failure contracts untested | tests for `unknown`, concurrent starts, a pause between quote and signature, recovery after publication |

## Round 2: REVISE (2 must). Both applied; not re-reviewed (one re-review was the budget for this task).

| Finding | Change |
|---|---|
| must: zero Router confirmations shown as "no call paid" | the comparison says "N Router-confirmed paid call(s)" and nothing when the summary is missing |
| must: recovered (terminal) hires could show pending states for ever | part modes `active` / `waiting` / `terminal`; a terminal part shows `not_reached`, `not_reserved`, `not_signed`, `no_bundle`, or `verified: fail` with `interrupted_no_verdict` / `not_paid`; test with a recovered hire holding a purchased call without a verdict and a reserved unsigned call |

Also after round 2 (not a finding): the desk calls `resolveForHire` and `hireEns` directly and writes the mandate
itself, instead of the `ensHireSeam` wrapper, because that wrapper's signature changed on the integration branch
(1534150) after this task branched; `hireEns` and `resolveForHire` are unchanged there.
