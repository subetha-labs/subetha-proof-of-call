REQUEST_CHANGES

- **MUST — `live/DEPLOY.md:1321`; `live/deploy/proof-of-call-worker.service:13`: Enable run-root access before K3, not in K5.** K3 requires startup recovery and K4 requires successful storage checks, but `ProtectSystem=strict` makes the run root read-only until K5 enables `ReadWritePaths=`. Recovery after an interrupted call can therefore leave the order/payment header and response plaintext behind. The claim “With the executor off nothing of it is needed” is false after prior execution. **Fix:** enable the mount dependency and writable run-root exception before K3; retain them during recovery at `WORKER_EXECUTOR=0`. Keep capability advertisement gated on WX-3.

- **MUST — `live/DEPLOY.md:1342`: “mount it” can hide unresolved residue.** `run_root_same_filesystem` can mean an ordinary directory containing an interrupted execution, or failure to inspect the execution directory/parent. Mounting tmpfs over that directory hides its files from reconciliation, potentially leaving credentials and plaintext indefinitely. **Fix:** diagnose which device lookup/comparison failed; require containment and recovery of existing entries before mounting over the path. Unowned entries must follow the quarantine procedure. Do not prescribe mounting for an inaccessible execution directory.

- **MUST — `live/DEPLOY.md:1333`: The document incorrectly attributes integrated checks to committed WK1.** WK1 supplies `checkRunRoot`; it does not invoke it at startup or before reservations. Those calls and their admission consequences belong to WK2. Likewise, the two-minute deletion promise at **1290–1292** requires WK2’s collector scheduling and excludes unresolved cleanup. **Failure scenario:** an operator treats these as protections already enforced by this commit. **Fix:** distinguish committed helper/store behavior from specified, unimplemented integration, and qualify physical deletion with `cleanup: "done"`.

- **SHOULD — `live/DEPLOY.md:1274`: Provision the mount point explicitly.** On a fresh host, adding the fstab entry and running `mount <path>` does not establish that the directory exists. **Failure scenario:** K1 fails immediately with a missing mount point. **Fix:** create an empty mount point explicitly, or start the generated systemd mount unit that provisions it; preserve the residue safeguards above.

- **SHOULD — `live/DEPLOY.md:1204,1244,1310,1416,1430,1442`: Apply the promised local implementation labels consistently.** W2’s gateway response/admission expectations depend on WS1/WS2; W4 depends on WS2; K4’s startup report/supervision depends on WK2/WK3; rollback, emergency recovery, and monitoring descriptions depend on those integrations. The opening disclaimer helps, but these passages lack the local labels promised there. **Fix:** add explicit specification labels without labelling existing Caddy/systemd behavior as unimplemented.

- **SHOULD — `tests/witness/grant-deploy-files.test.ts:76,150`: Strengthen or narrow the test claims.** The route checks duplicate selected grammar examples rather than compare with protocol builders/classification. “Existing routes unchanged” checks matcher strings, not methods or proxy settings. **Failure scenario:** protocol drift or a changed legacy upstream passes this test. **Fix:** exercise protocol-derived valid/invalid cases and either compare legacy block structure or rename the narrower assertion. The “not safety evidence” disclaimer is appropriate.

The Caddy templates otherwise pass static review: exact raw path/method shapes, no normalization or wildcard widening, adequate body allowances, unchanged existing blocks, and matching payer-stream settings without new buffering or stream timeout. The nonce header is indeed shared. Log protection is explicitly installed and verified before enabling grant blocks. I found no suspected invalid syntax against the [Caddy matcher documentation](https://caddyserver.com/docs/caddyfile/matchers#vars-regexp); this is **unverified static reasoning**, not v2.11 validation.

Recommendations on the reported contradictions:

- **(a)** Standardize on `executor-resolve <key>`; amend design 7.1 and specify user/environment, locking, and service-stop requirements in WK3.
- **(b)** Keep the demo host excluded. Prefer a separate worker host; co-location requires an explicit requirements revision, not deployment approval alone.
- **(c)** The prohibition on enabling before measured WX-3 limits is adequate. Clarify the isolated measurement setup and apply final limits before advertising.
- **(d)** Retain the shared pause file/allow-list as specified. Their cross-mode effects and combined drain are clearly disclosed.
- **(e)** Prefer the paused startup, report inspection, then unpause sequence; reconcile the brief to that safer order.

WX-2b/WX-3 gates, public-stage privacy gating, independent-operator requirements for run-specific privacy claims, and WD-5 labels are substantially correct. The empty-baton repair stops all starters; the two unresolved lock cases appropriately prescribe no repair. No new secret values or main facilitator-token recommendation were found. All eight changed files fall within WS3 ownership.

Validation: both focused files passed, **18 tests total**, using the native config loader; `git diff --check` passed. No files were edited.

Could not verify: Caddy adaptation or grant traffic, log redaction, Linux tmpfs/systemd behavior, host resource limits, real recovery, or any WS1/WS2/WK2/WK3 integration.
