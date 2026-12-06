- **Verdict: APPROVE**

- **Findings, most severe first**
  - **Minor, non-blocking — `live/dev-local/witness.ts:12`:** The usage comment still recommends sourcing an env file and says `run.sh` does that. This contradicts the corrected implementation, and literal values containing spaces would not survive that command. Smallest fix: replace the example with `live/dev-local/run.sh start witness` and describe its validated `env -i` startup.
  - No blocking findings. **A is fixed:** shared strict format validation, file-and-line errors, literal argument passing, required gateway/facts ports, and tunnel collision checks. **B is fixed:** the history wording agrees with `evidence/README.md:53` and `:95`.
  - The label changes preserve USDC wording, select zUSDC correctly, and retain the specified unknown-inbound fallback. The remaining USDC provider price describes the upstream asset.

- **Carry-overs to record**
  - E2/E3/WE2, WX2b/WX-4, remaining CZ2 work, CZ3, Linux validation and public rollout remain pending.
  - These are three successful purchases in one local session; they establish neither isolation nor body privacy nor live failure handling.
  - Reviewed all changed files and relevant supporting code/evidence. Shell syntax and `git diff --check 1189d35` passed. No files modified; runtime tests and live transactions were not executed.
