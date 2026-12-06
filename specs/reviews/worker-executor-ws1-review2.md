APPROVE

Round-1 findings:

- **MUST 1 — resolved.** Shutdown synchronously fences grant admission before clearing credentials. Checks after awaits and before publication prevent late registrations or grantee claims. Retrievals remain available. Continuing an already-published claim through dialing is consistent with the payer path.
- **MUST 2 — resolved.** Grant-store initialization failure now disables grant operations without aborting service startup. Production-wiring tests cover the three stated faults and payer functionality.
- **SHOULD 3 — resolved in test coverage.** Shutdown races, pre-authentication budget exhaustion, the injectable credential cap, and throwing limit operations are covered.

No new blocking defects found:

- **Unavailable store:** uniform `503 mode_off` is explicitly permitted by design §5.3. It reveals service availability, not whether the requested purchase is registered. `readGrant` checks ownership before accessing the store, so its `500` versus `404` does not expose registration state to non-owners.
- **Budget:** all ordinary G4 authentication failures reach the same recovery and budget decision, including missing registration, wrong digest, outliving request, and wrong/invalid signer. Earlier malformed-request, expiry, and store-fault responses remain distinct by design. This is not constant-time storage access, but I found no new concrete registration oracle introduced by moving the budget decision.
- **Limit exceptions:** durability failures still trigger fatal handling. The concrete session-limit methods receive validated addresses and have no ordinary throwing path there. One test limitation: an injected release failure leaves the grantee-key counter occupied; the test establishes return of **shared** capacity, not complete accounting recovery.
- **WS2 seam:** `workerExecutorOn === false` during shutdown correctly represents admission availability. WS2 should use that effective state when publishing availability.

Taken together, WS1 is approved as the basis for WS2, WR3, WK3’s attach, and WE1.

Reviewed the supplied source/harness changes, four grant test files, grant store/limits, and relevant design sections. No files changed. `tsc --noEmit` and `git diff --check` passed.

**Could not verify:** runtime tests—Vitest failed at startup with `EPERM` writing its generated configuration in the read-only sandbox—or empirical timing resistance, Linux behavior, and power-loss durability.
