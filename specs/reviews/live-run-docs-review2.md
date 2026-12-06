- Verdict: **REQUEST_CHANGES**

- Findings, most severe first:

  1. **[P1] `live/dev-local/run.sh:35` — Tunnel validation and service startup interpret env files differently.** The guard reads only literal `NAME=value` lines, while line 77 sources shell syntax. For example, `export WITNESS_ROUTER_FACTS_PORT=8541` is invisible to the guard but configures the witness correctly. With `WORKER_PORT=8541`, the tunnel can expose the Router facts listener. The same mismatch affects the status port and overridden gateway ports. **Smallest fix:** use one consistent parser for validation and startup, rejecting unsupported syntax; require the facts port rather than treating it as optional. Round-one finding (1) remains unresolved.

  2. **[P2] `README.md:210` — The “only earlier zUSDC payment” claim contradicts repository records.** `evidence/README.md:63` records the 05:03 credential-handover payment, while line 97 records another zUSDC purchase at 05:12 with a different upstream transaction. The singular claim is repeated in the architecture document, toolkit README, live-run record and README stage explanation. **Smallest fix:** say “Earlier zUSDC payments recorded here were separate Router handover checks on 2026-12-04, outside the Proof of Call flow.” Round-one finding (4) is only partially fixed; today’s three-purchase count is consistent.

- Carry-overs to record:

  - Round-one fixes (2), (3) and (5) are present: internally constructed ENS transactions with ownership checks, cloudflared’s cleared environment retaining PATH/HOME, and `router-hosted`.
  - The two changed amount labels correctly follow inbound assets, preserve USDC wording, and retain the documented unknown-asset fallback. Added tests cover these cases; I did not execute them.
  - Keep CZ2 remainder, CZ3, E2/E3/WE2, WX2b/WX-4, Linux verification and public rollout open. The run record clearly discloses same-machine execution, removed containment, inconclusive privacy and no live failure cases.
  - Reviewed all supplied changed files and relevant supporting code. `git diff --check` and shell syntax checks passed; an in-memory check confirmed the env-parser mismatch. No files modified or transactions sent.
