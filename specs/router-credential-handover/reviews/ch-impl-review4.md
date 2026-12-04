VERDICT: APPROVE

No findings. In-flight IDs are removed on all exit paths, including reservation throws and refusals. Stored promotions are not double-counted; resume paths add no in-flight entries. Vault release occurs only after successful reservation and when `stored` is false.

Reviewed `src/core/handover.ts`, supporting store/vault behavior, and added purchase tests. Tests not run: they require filesystem writes unavailable in this read-only session.
