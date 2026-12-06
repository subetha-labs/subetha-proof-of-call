REQUEST_CHANGES

Round-1 disposition:

- **MUST 1 — resolved:** run-root access moves before K3 and remains enabled during recovery at `0`.
- **MUST 2 — partly resolved:** diagnosis and in-place recovery replace mounting over residue, but the new procedure has the systemd sequencing defect below.
- **MUST 3 — resolved:** committed WK1 behavior is distinguished from future integration; physical deletion is qualified by `cleanup: "done"`.
- **SHOULD 1 — resolved:** the generated mount unit provisions the mount point.
- **SHOULD 2 — resolved:** local implementation labels cover the identified passages.
- **SHOULD 3 — resolved:** tests use protocol builders/classification and compare legacy methods, patterns and directives.

New findings:

- **MUST — `live/DEPLOY.md:1398–1405`: reload systemd after both unit edits.** Commenting out `RequiresMountsFor=` followed by restart does not reliably change the loaded dependency graph. Likewise, restoring it *after* K1’s reload leaves the restored dependency unloaded. Add `sudo systemctl daemon-reload` after each edit, before restart/start. Otherwise recovery can retain the old mount dependency, and the final start can lack the restored protection. [systemctl documentation](https://www.freedesktop.org/software/systemd/man/latest/systemctl.html#daemon-reload)

- **SHOULD — `live/DEPLOY.md:1339–1350`: specify a separate WX-3 execution directory.** A separate tmpfs isolates run files, but the storage/cleanup cases also operate on execution records, quarantine and locks. Explicitly require a disposable `WORKER_EXECUTION_DIR`, fixture-only configuration and write exceptions scoped to those paths. The unspecified WX-3 command prevents concluding that production data is actually touched.

The residue procedure is explicitly labelled WK2/WK3, and its recovery behavior matches design 7.4. Under that specification, starting at `0` does not launch a new call or create a new execution run directory.

Reviewed all eight changed files and relevant storage/design code. Both focused test files passed: **18 tests**. `git diff --check` passed. No files edited.

Could not verify: Linux/systemd execution, Caddy adaptation or traffic, log redaction, actual WX-3 command/data isolation, host limits, or unimplemented WS1/WS2/WK2/WK3 integration.
