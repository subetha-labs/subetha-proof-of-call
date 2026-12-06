**APPROVE — DESIGN may rely on revision 3. No MUST findings.**

- **(a) Closed.** C-1 explicitly permits restricted acceptance only for a listed payer using the explicit acceptance option; it remains non-default. O-5 and A-1 consistently permit the narrowly defined partial local result, require its disclosure, and require paid acceptance to demonstrate the missing coverage before public availability.
- **(b) Closed.** O-5 and Z-15 distinguish execution admission from Router purchase access. Z-15 explicitly acknowledges “paid, not verified, nothing refunded,” requires recording the exposure, and mandates the existing rail and Router limits. Those limits bound exposure; they do not promise purchase authorization.

**SHOULD — address during design:**

- **Public allow-list privacy:** Publishing addresses reveals acceptance participation and links that role to public transaction history, including before a participant buys anything. Use dedicated test payer addresses and disclose publication to participants. Address publication alone does not grant execution authority: F-2/X-2 still require purchase ownership and the recorded payer’s signature.
- **Admission ordering and scope:** Specify that restricted-profile membership is an additional admission condition, checked against trusted purchase facts, never a substitute for X-2 authentication. Preserve unknown/unauthorized indistinguishability. Apply it to **new executions**, preserving X-4’s authenticated duplicate-state retrieval before admission checks and X-5’s recovery access. Test unlisted payers in both modes and retrieval after allow-list removal. These requirements are compatible; the design should make their composition explicit.

**NIT:** Section 10 still references “Z-1…Z-14”; include Z-15.

Reviewed `specs/requester-executor-requirements.md`, with cross-checks against `specs/witness-requirements.md` and `specs/delegated-d.md`. Read-only document review; no files changed or runtime tests run.
