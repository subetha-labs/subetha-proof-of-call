REQUEST_CHANGES

**MUST**

- [New evidence, lines 16–35](evidence/witness-hire-nested-20261205T0019Z.md:16): JSON does **not establish** deployed commit/branch, deterministic brain configuration/no model involvement, transaction receipt `status: 1`, or the prior six-call rollout authorization. Supply supporting records or explicitly separate these as operator-reported facts. Transaction URLs and `paid.state` are present; receipt statuses are not. The recorded root cap is **2 calls**, not 6.
- [Opening](evidence/witness-hire-nested-20261205T0019Z.md:3), README and SUBMISSION: JSON establishes a completed nested hire through the sponsored service, but does not capture the initiating POST body or browser interaction. Say “the public `/hire` API” consistently unless browser execution is separately evidenced.
- Include the **currently untracked JSON** in the submitted change; otherwise the linked evidence is missing.

**SHOULD**

- Explicitly preserve the JSON’s limitations: all demonstration parties share SubEtha as operator; verification trusts that witness; “backed” means a matched quote, not verified answer correctness.
- Qualify signature validity as **reported by the requester**. `hire.signedTexts.answer.text` is `null`, and child signed payloads are absent, so this snapshot cannot independently verify either answer signature. Its generic `independentCheck.cast` answer command is consequently unusable.
- The evidence index’s earlier-run “first,” commander-exit and zero-audit-disagreement claims require the earlier run’s evidence; this JSON alone does not substantiate all of them.

**NIT**

- Replace “no keys” with “no private keys”: public addresses and signatures are intentionally included.

All recorded identifiers, timestamp, addresses, child status, amounts/split, verification flags, answer/claim text, budget usage, zero top-level paid calls and absent contrast match the JSON. **No secret token, private key, payment-header value or `ownerKey` found**; payment headers are mentioned only in explanatory text.

Reviewed all four Markdown changes and the full JSON. Read-only review; no files changed or tests run.
