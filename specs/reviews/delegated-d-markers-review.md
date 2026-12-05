REQUEST_CHANGES

- **MUST — README.md:64, docs/SUBMISSION.md:70, live/src/hire.ts:102:** “laptop” is unsupported. The evidence specifies the owner’s Mac (macOS arm64), which could be a desktop. Use “owner’s Mac.”
- **SHOULD — README.md:193:** Including “`/hire` nested option” under the recorded-run status implies that public flow was exercised. Clarify that the run used `poc serve` and the live `/hire` option remains disabled.

Otherwise, the evidence supports the UTC date, hiring direction, commander CLI exit before child binding, four valid signatures, verified call, and zero audit disagreements.

Reviewed all six changed files and both evidence files. No stale field/constant references outside `specs/`; rename is consistent. The UI retains its unavailable notice and disabled checkbox.

Typecheck, JavaScript syntax, and diff checks passed. Tests could not start because the read-only sandbox blocked Vitest’s temporary config write.
