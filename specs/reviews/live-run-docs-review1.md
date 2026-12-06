- **Verdict: REQUEST_CHANGES**

- **Findings, most severe first**
  1. **P1 — `live/dev-local/run.sh:26`: Tunnel protection covers only three literal default ports.** Configuring the witness or Router facts listener on another port allows the tunnel to target it. Leading-zero spellings also bypass the string blacklist. Smallest fix: require a canonical worker port, match it against the worker configuration, and reject collisions with the configured witness, drain and facts ports.

  2. **P2 — `live/dev-local/ens-send.ts:28`: The signing helper permits arbitrary calldata to either allowed contract.** Direct invocation can change an existing name’s resolver records using the manager’s authority; the shell wrapper’s unowned-name check does not protect this entry point. The chain and destination restrictions are present. Smallest fix: move the complete new-name registration workflow into the signing process, construct its calldata internally, and restrict record writes to the name registered successfully by that invocation.

  3. **P2 — `live/dev-local/run.sh:68`: The tunnel inherits the calling shell’s environment.** Exported credentials reach `cloudflared`, contradicting the stated empty-environment guarantee. Smallest fix: launch it through `env -i PATH="$PATH" HOME="$HOME"`, as with the Node services.

  4. **P2 — `README.md:198` and `README.md:205`: The payment count is misleading.** “Ran once” followed by “Every other payment … was in test USDC” conflicts with the two toolkit hires paid in zUSDC. Smallest fix: say “two toolkit hires during one local session,” and explicitly exclude both from the historical USDC statement. Use the same count in the toolkit README and architecture document.

  5. **P3 — `live/dev-local/README.md:31`: The documented Coordinator provider ID is wrong.** It says `router-local`; the catalogue and run record use `router-hosted`. Change the README value to `router-hosted`.

- **Carry-overs to record**
  - Preserve E2/E3/WE2, WX2b, WX-4, CZ2 remainder, CZ3, Linux validation and public rollout as unfinished. The live successes establish neither isolation nor body privacy nor failure handling.
  - Add label coverage for a nonzero zUSDC consumption, an unknown inbound, and complete byte-identical USDC summaries. The inspected implementation correctly selects both labels and falls back to `test USDC`.
  - Reviewed all supplied changed files and relevant surrounding code. Shell syntax checks and repository TypeScript checking passed; the latter excludes `live/dev-local`. Runtime tests and live transactions were not run. No files were modified.
