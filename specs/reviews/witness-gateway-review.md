<!-- Witness gateway (T2a–T2c, T3a), independent review round 1: Codex CLI, gpt-6-astra, read-only, 2026-12-05, on
commit d390a19. Verbatim output (local paths in links made repository-relative). All findings applied in the next
commit; see witness-gateway-review2.md. -->

VERDICT: REVISE

- **must** — [witness/src/gateway.ts:164](witness/src/gateway.ts:164): `cleanupFailed()` disables admission but does not stop queued executions or recovered proofs. The scheduler continues after the failed job, potentially running alongside surviving executor processes. An in-memory reproduction ran both queued proofs despite the first reporting cleanup failure. **Fix:** fence the shared scheduler against further dispatch and trigger service shutdown so unit-level containment kills remaining children before recovery. Test with queued session and proof jobs.

- **must** — [witness/src/gateway.ts:368](witness/src/gateway.ts:368): The admission error handler assumes a thrown `store.write()` means nothing was published. However, directory fsync can throw **after rename**. The handler then releases the ticket without enqueueing the published `admitted` record. Retries return that record indefinitely; nothing executes until a restart. **Fix:** distinguish pre-publication failure from uncertain durability. On uncertain durability, fail closed and initiate recovery rather than continuing with an orphaned admission. Inject failures after rename and during directory fsync.

- **must** — [witness/src/gateway.ts:488](witness/src/gateway.ts:488), [gateway.ts:507](witness/src/gateway.ts:507): Terminal publication errors leak tickets. If rename succeeds and directory fsync throws, `#guarded()` reads a terminal record, skips `#terminal()`, and never releases its ticket. Persistent write failures also leave tickets held while errors are swallowed. Reproduction ended with a `failed` record, one outstanding ticket, and admission still enabled. **Fix:** track ticket ownership independently of the record reread, reconcile it after successful durable terminal publication, and stop the service for recovery when durability cannot be established.

- **should** — [witness/src/gateway.ts:629](witness/src/gateway.ts:629): Eviction cannot finish after a crash between writing the tombstone and removing the bundle. Subsequent sweeps exclude records with `evictedAtMs`, leaving their bundle files permanently uncounted. Also, normal runtime only schedules slot sweeps; retention runs automatically only at startup. **Fix:** reconcile tombstoned bundle files during startup, and schedule retention during normal operation. Test the tombstone-before-unlink crash boundary.

Reviewed `witness/src/**`, `tests/witness/**`, and the specified design/protocol/runner references. `npm run types` passed. Witness tests were blocked before execution by read-only filesystem permissions on Vitest’s config cache. No files changed.
