# specs/

The specification, prompt and review artifacts used to direct AI tools, as the event rules require for spec-driven development.

| File | What |
|---|---|
| `agent-delegation-requirements.ja.md` | Requirements v1.1 for the delegation flow, as written (Japanese original) |
| `agent-delegation-requirements.md` | The same requirements in English (condensed, faithful) |
| `agent-delegation-design.md` | Design of the two role tools, the file formats, the policy check, the ledger and the verdict |
| `reviews/ad-req-review1-prompt.md` | Prompt given to the independent reviewer (Codex CLI, `gpt-6-astra`) for the requirements |
| `reviews/ad-req-review1.md` | The reviewer's output (verdict REVISE; all findings applied in v1.1) |
| `reviews/impl-review1-prompt.md` | Prompt given to the independent reviewer (Codex CLI, `gpt-6-astra`) for the design, implementation, tests, demo and evidence |
| `reviews/impl-review1.md` | The reviewer's output (verdict REVISE: 3 must-fix, 5 should-fix, 2 notes). All must-fix and should-fix findings and the receipt-check note were applied in the commits that follow it; the changes themselves have not had a second independent review |

Local absolute paths in the review artifacts were replaced by `<router>`, `<zktls-lab>`, `<local-path>` or `<repo>` (this repository's root); nothing else was edited.

The specifications of the Router's credential-handover entry (a separate, parallel change made in the Router repository during the event) live in that repository under `docs/credential-handover-*.md`.
