REVISE

- **MUST — `live/src/hire.ts:1730`:** R1 removes child-citing claims from `worker-answer.json` and stores the complete answer in `delegated-answer.json`. Consequently, real nested hires show no child-citing claims. Read and validate R1’s delegated answer format, adapt its version for R2’s parser, and pass the complete claims to the verdict. Add a fixture matching R1’s actual files.

- **MUST — `live/src/hire.ts:991` / `live/src/hire.ts:1248`:** Nested views retain `signedTextsOf`’s ordinary answer reconstruction. It omits child-result transcript entries and delegated claims, producing text different from what W1 signed while displaying `validByRequester: true`. Reconstruct using the delegated claims and supplied-result digests, or explicitly suppress the unavailable nested answer signing text. Test signer recovery against a nested fixture.

- **SHOULD — `live/public/hire.js:178`:** “At most” presents `childBudget` as enforced, but the adapter only enforces ancestor caps; a worker can request a larger child budget. Enforce the configured child limits before binding, or label these figures as requested targets and clearly state the actual enforced limits.

Reviewed the listed implementation, assets, docs, tests, spec, and R1/R2 interfaces. `tsc --noEmit` passed. Runtime tests were not run under the read-only constraint.
