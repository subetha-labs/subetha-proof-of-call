# specs/

The specification, prompt and review artifacts used to direct AI tools, as the event rules require for spec-driven development.

| File | What |
|---|---|
| `agent-delegation-requirements.ja.md` | Requirements v1.1 for the delegation flow, as written (Japanese original) |
| `agent-delegation-requirements.md` | The same requirements in English (condensed, faithful) |
| `agent-delegation-design.md` | Design of the two role tools, the file formats, the policy check, the ledger and the verdict |
| `reviews/ad-req-review1-prompt.md` | Prompt given to the independent reviewer (Codex CLI, `gpt-6-astra`) for the requirements |
| `reviews/ad-req-review1.md` | The reviewer's output (verdict REVISE; all findings applied in v1.1) |

Local absolute paths in the review artifacts were replaced by `<router>`, `<zktls-lab>` or `<local-path>`; nothing else was edited.

The specifications of the Router's credential-handover entry (a separate, parallel change made in the Router repository during the event) live in that repository under `docs/credential-handover-*.md`.
