REQUEST_CHANGES

Two behavioral gaps block WT1. The factory wiring and reservation ordering otherwise look sound.

**Findings**

- **MUST — Preserve an existing configuration without an explicit new choice.** `packages/toolkit/src/setup.ts:156` selects requester-executor whenever it is publicly offered; `setup.ts:420` then overwrites the configuration. Scenario: an existing worker-executor acceptance configuration, witness advertising public requester-executor and restricted worker-executor, and plain `poc setup`. Setup silently replaces worker-executor with requester-executor and drops acceptance. The public-stage, unacknowledged proposal path correctly writes nothing, but that does not establish general preservation. Add byte-identical tests starting from worker-executor before the public stage, including withdrawal. Owner: WT1.

- **MUST — Refresh availability before resolving a new hire.** `packages/toolkit/src/mcp.ts:208` uses `current()`, whose successful description is cached for 30 seconds. Scenario: start while worker-executor is offered, withdraw/pause it or remove the payer, then immediately hire. The cached check passes; `agents/requester-mcp/src/core.ts:705` resolves the worker and `core.ts:739` commits budget. The fresh reservation check prevents payment, but the requested **before resolution/commitment** guarantee fails. Test this through `prepareRequester` and the real core, with resolution and commitment counters. Owner: WT1.

- **SHOULD — Correct the compatibility explanation.** `packages/toolkit/src/witness-client.ts:74` incorrectly attributes the two-mode parser to released 0.1.2. The copied 0.1.2 reader ignores mode fields; C3’s capability reader rejects the new mode. Keep the binding release-before-nonzero-stage deployment order, but distinguish those versions.

- **SHOULD — Make test claims precise.** `tests/requester-remote/worker-executor-toolkit.test.ts:267` enumerates 264 selected combinations, not every possible description. `worker-executor-toolkit-hire.test.ts:450` is vacuous after asserting one `executeCall`: adding its count to `executionState` cannot prove bundle retrieval. The verified verdict assertions provide meaningful downstream evidence. At `:466`, rename “process restart” to reconstruction of the core in the same process.

**Verdicts on the ten decisions**

| # | Verdict |
|---|---|
| 1 | Accept. Setup requires public advertisement plus demonstrated state. Runtime honoring public advertisement preserves previously configured restricted homes; witness-side public enablement remains gated. |
| 2 | Accept. Acknowledgement is required at both stages, with state-derived disclosure lines printed before selection. |
| 3 | Partially reject. Proposal eligibility and its no-acknowledgement stop are correct; general existing-configuration preservation fails as above. |
| 4 | Accept. Restricted worker-executor needs `--acceptance` and listed membership. |
| 5 | Accept temporarily. Preserving C3’s pinned message avoids an unrelated test-contract change, but the incomplete diagnostic needs a coordinated CLI/test follow-up. |
| 6 | Functionally fail-closed, but an unresolved contract deviation. The wrapper recognizes the exact record; child-runner refuses it. “From WR3” explicitly assigns widening to WT1 despite the ownership-row omission. The coordinator must record acceptance of this alternative or assign the widening before closing WT1. |
| 7 | Accept for WT1’s capability reader. WR3 refuses absent/non-object `verifierGrants` before worker reservation. Note that it checks object presence, **not full grant-limit schema validity**. |
| 8 | Accept the reservation wrapper: spend gate → fresh description and toolkit membership decision → WR3 reserve. The separate new-hire cache issue remains. |
| 9 | Accept. Per-home selection supplies WR3’s paired members; worker-executor homes receive a refusing home transport, never `WitnessTransport`. |
| 10 | Accept for the implemented traces. Missing mode records with executor hire input or worker-executor call traces fail closed. |

**Compatibility, money, and integration evidence**

The parser widening preserves previously accepted C3 results by inspection: only the recognized mode sets and public-list maximum change. It accepts distinct public lists of up to three modes and restricted requester/worker modes with the existing matching-list, payer, and profile rules. Duplicate modes, four-element lists, public/restricted overlap, restricted witness-executor, and inconsistent restriction lists remain refused. Released 0.1.2’s copied reader accepts these mode shapes as unknown fields, preserving its named fields.

Existing configurations retain their runtime mode when read or started; legacy configurations still mean witness-executor. The setup overwrite finding is the exception. Local-worker and delegated requests are refused before task commitment. No fallback transport was found.

The requester passed to ENS hires is `config.payerAddress`; configuration parsing requires EIP-55, and setup derives it from the funding key. `signText` uses the production Router signer. `TestPorts` and `bodyPrivacyState` have no CLI/environment plumbing: production MCP and serve entry points do not supply them.

The two pins are **existing values**, unchanged in HEAD:

- macOS: `fb330265653d23a8cfbfef05500b408d9e488a7f5d0ba84f2f23f77ac976c92e`
- Linux: `adf6ab438ca36f4fadbc50f17df35b0511bdfeeebabd794d022b080e5caa522d`

Sources: `packages/toolkit/src/pins.ts:25`, `:27`, and the published-build table in `packages/toolkit/README.md:86`. The new constant derives its values from that existing map.

The integration test genuinely invokes toolkit MCP `hire_worker`, `prepareRequester`, core, hire-ens, hire, WR3’s adapter, and the real worker service over TLS with a fake runner. Worker entry-point spies and witness HTTP counters are outside production code. Attach/session evidence is simulated explicitly; this is wiring evidence, not real zkTLS evidence. Restart coverage reconstructs the core; WE1 owns real kills. Unsupported platforms skip these integration cases.

**Reported contradictions and ownership**

- **Child-runner:** fail-closed behavior is safe for S1, but the binding handoff conflict needs an explicit coordinator disposition before WT1 closes. Owner: WT1/coordinator; nested behavior remains WN1.
- **Tool-input mode:** record a follow-up for the requester MCP/schema owner, coordinated with WT1. CLI reselection supplies an explicit alternative path, so the missing tool field alone need not block WT1. Design 12 should accurately describe the supported interface.
- **Wrong `hire_worker` description:** `agents/requester-mcp/src/tools.ts:183` is false for this mode. Record a **release-blocking** follow-up for the MCP tools owner with WD1 review. Public enablement being closed does not excuse shipping this description to restricted users. It can be separate from WT1 integration, but must precede the widened toolkit release.
- **“No toolkit” documentation:** update through WD1/documentation coordination, with stage lines owned by S and release checks by the rollout owner. This is a recorded follow-up, not a reason for unauthorized edits outside WT1.

Reviewed the tracked changes, both new tests, and the relevant contracts and runtime dependencies. No files changed. `npm run types` and `git diff --check` passed. Focused Vitest execution failed at startup with `EPERM` creating Vite’s temporary config under the read-only filesystem; no tests ran. I did not independently verify npm artifacts, real process kills, or deployed behavior.
