APPROVE

Round-2 findings:

| Finding | Disposition |
|---|---|
| MUST: unchecked statement evidence persists credentials | **Resolved.** Intake now checks R’s acceptance digest, received bundle hash, rebuilt text, pinned signer and signature before persistence. |
| SHOULD: retention starts at admission | **Resolved.** Defaults now use the task deadline; admission-relative overrides are explicitly test-only. |
| SHOULD: reservation-note publication race | **Resolved.** Hard-link publication prevents overwriting a competing note; EEXIST triggers comparison. |

No new blocking defects found.

- **Signature canonicality:** `isSignatureHex` requires lowercase, fixed-length encoding, low `s`, and `v ∈ {27,28}`. Recovery additionally validates scalar ranges. High-s malleability and alternate v encodings cannot bypass intake. Worker-selected valid signatures remain within the expressly acknowledged residual channel.
- **Acceptance dependency:** optionality is a nonblocking integration hazard. If omitted when collection occurs, the statement is discarded; later collection of the saved bundle does not retry statement intake. Prefer a required dependency, retaining the lazy getter, and ensure WR3 tests attribution through its actual factory.
- **Filesystem behavior:** unsupported hard links cause `reservation_not_recorded` before purchase. Normal publication paths remove the temporary note. A process kill—or failure after `writePrivateJson` publishes its temporary destination but before entering the cleanup block—can leave a private, credential-free temporary file. This is housekeeping, not a correctness blocker.

Taking rounds 1–3 together, **WR1 is approved as the basis for WR2/WR3**.

Reviewed all six supplied files and supporting signature/filesystem helpers; changed none. TypeScript checking passed.

**Could not verify:** Vitest execution was blocked before tests ran by Vite’s configuration-cache write (`EPERM`). Real cross-process races, process-kill/power-loss recovery, filesystems without hard-link support, and WR2/WR3 integration remain unverified.
