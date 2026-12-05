REQUEST_CHANGES

The original MUST is resolved: `recover` explicitly permits `cleaned` for owned records with no identity and always returns `unconfirmed` for unowned inputs.

However, [section 4A](specs/worker-executor-tasks.md:432) still says:

> the executor releases the slot only after the runner returned `"done"` from `cleanup`

WK2’s contract-suite description also requires:

> `cleanup` before the slot is released.

Both conflict with the handling table’s release after `recover → cleaned`. Scope them to normal execution, or explicitly allow recovery/operator resolution.

Reviewed section 4A and WK2/WK3 briefs. No files changed; documentation review only.
