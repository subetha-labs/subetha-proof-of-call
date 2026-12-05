REQUEST_CHANGES

All four round-2 findings are resolved: operator-only resolution, persisted quarantine slot ownership and release, `AcceptedApiTarget`, and WT1’s WK2 dependency.

**New MUST — automatic recovery now rejects valid pre-launch recovery.** [Tasks §4A, line 467](specs/worker-executor-tasks.md:467) permits `cleaned` only when supervisor identities existed. A crash after publishing `admitted` but before creating the run directory has no supervisor identities. This forces `unconfirmed`, contradicting design §7.4’s `failed{restart: not_started}` with completed cleanup and WET-9’s required automatic readiness/new reservation.

Restrict the unconditional empty-identity refusal to unexpected/unowned entries; explicitly permit the valid owned pre-launch case, with a shared contract test.

Reviewed both task revisions and the design. No files changed; no tests run.
