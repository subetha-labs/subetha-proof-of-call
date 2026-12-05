# Independent review (round 4, task T1 part 2): witness shared formats `packages/protocol/src/witness.ts` (branch `task/witness-c`)

You are in the repository root of `subetha-proof-of-call` on branch `task/witness-c` (read-only). The witness specs
(`specs/witness-requirements.md`, `specs/witness-design.md` v1.3, `specs/witness-tasks.md`) were reviewed three times
and every finding applied. Task T1 part 2 now freezes the shared formats in code: `packages/protocol/src/witness.ts`
(new), exported from `packages/protocol/src/index.ts`, with frozen test vectors and unit tests in
`tests/witness-protocol.test.ts` (new), and a short "14.2 T1 part 2 notes" subsection in `specs/witness-design.md`
recording where the design was ambiguous and the stricter reading was implemented. The diff follows this prompt.
Read the design itself for the authoritative formats (sections 3, 4.2–4.5, 6.1, 6.3, 7, 9 and 14.1, 14.2), and the
existing `packages/protocol/src/{types,validate,order-id}.ts`, `agents/worker/src/agent.ts` (`CallOutcome`,
`responseTextOf`) and `agents/requester/src/plan-call.ts` (`CallRecord`) for what the module must stay compatible
with. Context: hackathon, freeze 2026-12-06 18:00 JST; after this commit four implementation lanes code against these
formats, so a format change later costs every lane. Pure code: no network, no Router or lab calls.

Check, in this priority order:

1. **Fidelity to the design's frozen formats.** Every type, field, literal and optionality of design section 3, 4.3,
   4.5, 6.1 and 9; the three signing texts of 7.1, 7.2, 7.3 line for line (keys, order, values, `\n`, no trailing
   newline, lowercase hex, EIP-55 addresses); the 7.2 supplied list `[[seq, outcome, callNumber|null,
   textSha256|null], ...]`; the canonical final-order bytes of 4.4 (compact, the lab's struct order, integers as
   integers) and that they are distinct from section 7's canonical JSON. Is anything missing, renamed, or added that
   the design does not allow?
2. **Canonicalization pitfalls.** Canonical JSON (key sort by UTF-16 code units, escaping, integers only, `-0`,
   surrogates, prototype objects, sparse arrays); the final-order `lab` / `exact` modes (duplicate keys, key order,
   number and string representations, whitespace, BOM, trailing data); base64 canonicality of the bundle; UTF-8
   handling of texts and digests. Can two parties compute different digests for the same logical value, or the same
   digest for different values?
3. **Signature-text domain separation and replay binding.** Can any value inject or split a line? Are the three texts
   mutually unconfusable (and unconfusable with EIP-712 / EIP-3009)? Does 7.3 bind witness origin, payment, order,
   intent digest, final-order digest, idempotency key and expiry as 4.2 step 9 needs; does the acceptance bind every
   K-2 field; does the answer bind the acceptance and R's own supplied transcript? Is the expiry check correct (future,
   at most 5 min / 15 min ahead)?
4. **Validators fail closed.** Exact keys (X-3: no Verifier, port, host or deadline field in an execution request),
   bounded sizes, no control characters, fixed reason codes that never echo values, consistency rules of
   `ExecutionView` (state vs failure vs bundle), `SupplyResultInput` outcome rules, `ProofCheck` two forms only, the
   Router binding check of 6.3 (status, attest result and digest together). Any path that returns ok on malformed
   or adversarial input, or that throws where a `Parsed` result is expected?
5. **Test vectors.** Are the vectors fixed inputs with exact expected bytes/digests, independently cross-checked where
   possible (e.g. the Keccak-256 and EIP-55 known answers)? Any important case untested?
6. The "14.2 T1 part 2 notes": is each stricter reading justified and harmless to the lanes, or does one break a
   later task (T2a–T6) or the existing local flow?

Output in English. First line: `VERDICT: APPROVE`, `VERDICT: APPROVE WITH CHANGES` or `VERDICT: REVISE`. Findings as
`must` (wrong or unsafe format that must change before lanes build on it) / `should` / `nit`, each with file and line
or section, a concrete scenario and the smallest fix. No padding.

---
