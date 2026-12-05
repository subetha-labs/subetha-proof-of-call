REQUEST_CHANGES

- **MUST — `live/DEPLOY.md:730` — Observing zero sessions does not safely drain admission.** The running process still accepts new attaches until restart; a session can attach between the zero-count check and shutdown and become `failed/interrupted` after payment. The zUSDC drain at line 808 also invokes the older procedure, whose first action restarts the live service without draining Verifier sessions. **Fix:** require a verified admission-stop-and-drain mechanism that preserves state reads and existing streams, including in-progress attaches. Until implemented and tested, label restart rollback as disruptive and insufficient to demonstrate O-2/A-9.

- **MUST — `live/DEPLOY.md:813` — The newly built Router is never selected.** Step 3 builds beside the existing checkout, but subsequent steps restart the existing unit/start script. An operator following these instructions can restart the old binary with unsupported rail configuration. **Fix:** explicitly perform the existing witness rollout’s step 3.2: update the unit’s `WorkingDirectory`, the start script’s `cd`, and `SUBETHA_ROUTER_DIR`; reload systemd where required, preserve the journal, and verify the running build.

- **MUST — `live/deploy/witness-catalogue.example.json:15` — The shared installation example now advertises restricted profiles before their configuration exists.** The original installation instructions still install this catalogue, while the new deploy-at-zero instructions leave both restriction lists unset. Under design 7, the resulting restricted entries and published restrictions disagree, so updated clients treat the capability as unavailable. The Provider id is also still a placeholder. **Fix:** explicitly instruct initial installation to omit zUSDC entries until the zUSDC rollout, then install real profile/Provider ids and restriction settings together.

- **SHOULD — `live/DEPLOY.md:676` — The Caddy prerequisite is circular.** The stage table requires successful host stream checks before restricted acceptance, but this step requires restricted acceptance to perform those checks. **Scenario:** operators must silently waive a stated prerequisite. **Fix:** distinguish tightly controlled restricted commissioning from acceptance readiness, and state precisely when the host checks must pass.

- **SHOULD — `live/deploy/proof-of-call-live.witness.env.example:41` — Future implementation details are presented as established facts.** The current `witness/src/main.ts` neither documents the list formats nor implements these four settings. **Scenario:** an operator consults the named header and finds no usable configuration contract. **Fix:** identify this explicitly as a B2 dependency and require verification against the deployed implementation. Similarly label the runbook’s new runtime guarantees as design requirements pending integration.

- **SHOULD — `tests/witness/catalogue-example.test.ts:125` — The Caddy assertions cannot establish route safety.** Removing `method GET`, adding another permissive route, or leaving the log-filter instruction uninstalled would still pass. **Fix:** describe these as template checks; make B3’s adapted-configuration and request tests the safety evidence. The catalogue parsing, retained USDC profile selection, asset pins and distinct zUSDC profile checks are meaningful behavioral coverage.

- **NIT — `live/deploy/witness.Caddyfile:117` — “No buffering in either direction” overstates `flush_interval -1`.** It controls response flushing, not a general bidirectional buffering guarantee. **Fix:** narrow the comment and leave upgraded-stream behavior to B3. [Caddy streaming documentation](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming).

The Caddy route itself matches the committed protocol: GET only, anchored original URI, correct identifier shape, loopback upstream, 1 KiB body limit, and no added stream timeout or explicit request/response buffers. The session-header deletion is correctly supplied as a **global-filter installation instruction**, not an active filter in this fragment. I found no suspected invalid syntax; this is **unverified reasoning, not Caddy v2.11 validation**. The optional regexp name is supported. [Caddy matcher documentation](https://caddyserver.com/docs/caddyfile/matchers#vars_regexp).

Deviation decisions:

- **(a) Accept** `flush_interval -1`, with the comment correction above.
- **(b) Accept** the public testnet Coordinator origin: design 14.9 specifies that public pin; it is not a credential or personal identity.
- **(c) Accept** invented profile ids as examples, replaced during deployment.
- **(d) Accept** deferring list serialization to B2, but mark that dependency explicitly.
- **(e) Accept** a restricted-stage illustration; **reject using it unchanged for initial installation**, as explained above.

No added token values or personal addresses found. Dedicated, separately revocable witness registration and exclusion of the main/hosted Router tokens are explicit. The pre-existing public host IP need not be removed for secrecy; replacing it with a placeholder is optional portability cleanup. Catalogue pins and the Z-15 limits/exposure statement agree with the specification.

All six changed files belong to B4. An untracked `node_modules` symlink is also present.

Validation: all **5 tests passed** using `--configLoader runner`; the exact requested command failed because its default loader attempted a forbidden temporary-file write. `git diff --check` passed.

Could not verify: Caddy adaptation or runtime behavior, installed log filtering, stream/reload handling, graceful shutdown, future B2/toolkit implementation, external Router settings, or any host deployment/paid acceptance run.
