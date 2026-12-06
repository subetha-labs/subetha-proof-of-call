APPROVE

The four supplied changes preserve their tests’ intended properties. Three other tests still have A’s random-address failure mode.

- **A — Correct diagnosis and fix.** `isChecksumAddress` compares the input with its computed EIP-55 spelling; an all-lowercase checksum is legitimately accepted. `parseSessionRecord` uses that predicate correctly. The fixed mixed-case example preserves rejection coverage, and the added positive assertion confirms the fixture is valid. No other affected assertion remains in `grant-admission.test.ts`.

- **B — Correct, with documented implementation coupling.** Currently, the front passes its clock through to `relaySession`; its first invocation is the remaining-deadline calculation after the 101 write completes. The gateway uses its separate harness clock. An idle-timeout termination fails the required `deadline` reason (and normally the elapsed bound); termination at ≥3,000 ms fails; never terminating fails the 120-second test timeout. Delays within the stated two-second tolerance intentionally pass. The first-call assumption is sound today, but an earlier clock read introduced later could reintroduce the flake. A stall exceeding one second *after relay startup* can also still prevent the byte from arriving in time.

- **C — Correct readiness fix; diagnosis appropriately qualified.** Waiting for a complete, valid port line handles missing, empty, and partial files while retaining the browser interaction assertions. Exit, timeout, and missing-page conditions fail explicitly. The reproduced ENOENT supports the startup-delay diagnosis; the empty-line explanation for port 80 remains plausible, not established.

- **D — Diagnostics only; no weakened assertion.** The failure predicate and success return are unchanged. Every caller expects exactly `"explicit"` or `"from-lab-dir"`; the expanded failure string cannot satisfy either. The timeout hypothesis fits the error mapping, but elapsed time is only a clue—it cannot conclusively distinguish a timeout from a delayed spawn error.

Other occurrences of A’s data-dependence:

- `tests/identity/sign.test.ts:73`: randomly generated `worker.address.toLowerCase()` is expected to produce `expected_address_invalid`; an already-lowercase checksum instead verifies successfully.
- `tests/witness/grant-view.test.ts:294`: lowercasing the randomly generated worker address can leave the valid record unchanged, producing 200 instead of the expected 500.
- `tests/witness/verifier-front-stages.test.ts:977`: randomly generated `a.address.toLowerCase()` can remain valid, so the expected configuration rejection does not occur.

These should receive deterministic invalid-spelling fixtures too.

For completeness, the other address-lowercasing sites searched are **not subject to that random failure**:

- Fixed fixtures used for rejection: `witness-protocol.test.ts:231,390,418,674`; `verifier-session-protocol.test.ts:694`; `execution-grant-protocol.test.ts:452,491,527,1067,1121,1128,1396,1650,2114`; `requester-remote/requester-executor-toolkit.test.ts:274`; `witness/grant-store.test.ts:155–156`; changed `grant-admission.test.ts:875`.
- Normalization, acceptance, comparison, or conditional expectations: `witness-protocol.test.ts:229`; `identity/sign.test.ts:184`; `inbound-asset.test.ts:147,220`; `requester-remote/toolkit.test.ts:182,685`; `preflight-live.test.ts:73`; `hire-page/directory.test.ts:59–60`; `policy.test.ts:70–71,136`; `witness/grant-limits.test.ts:204,207,209–210`.

`git diff --check` passed. No files were modified.

I could not independently verify the reported loaded-run measurements, reproduce the Chrome/timeout failures, or execute the tests in this read-only review. Approval covers the supplied diffs; additional worktree changes, including `live-mcp.test.ts`, were outside scope.
