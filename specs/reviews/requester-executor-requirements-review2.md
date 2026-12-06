**REQUEST_CHANGES.** DESIGN should not yet rely on this revision.

Reviewed: [specs/requester-executor-requirements.md](specs/requester-executor-requirements.md). Read-only review; no files changed or tests run.

The five previous MUSTs:

1. **Closed:** C-1/C-2 prohibit downgrade without acknowledged consent and preserve existing selections.
2. **Closed:** F-6 requires published, finite authentication and capacity limits, including global, principal/address and concurrent-session payer limits. DESIGN can assign concrete values.
3. **Not closed — MUST: C-1, O-5, RE-13.** C-1 says restricted-mode setup **“stops unless the user explicitly selects witness-executor”**, while O-5 permits requester-executor through an **“explicit acceptance option.”** State that exception explicitly in C-1, including who may use it. Also reconcile O-5’s stage-2 requirement that A-1 be **“met”** with its allowance for partly met A-1: specify whether that partial result permits stage 3. Otherwise the acceptance path remains ambiguous.
4. **Closed:** A-8 covers all four combinations; A-9 covers rollback during an active session, including host evidence.
5. **Closed:** D-6/D-7 and section 2 describe cumulative destination-loss exposure, pinning limitations, Coordinator visibility, public chain data, and transient versus retained access.

**MUST — O-5/RE-13: resolve the zUSDC restriction promise.** The document says capability access is **“for an allow-list of payer addresses only”** and **“everyone else is refused.”** The stated Router gap contradicts that promise; I found no unlisted-profile exception in this file. An unlisted, discoverable zUSDC profile can be acceptable for this testnet increment, but the requirement must explicitly distinguish restricted execution access from publicly reachable purchases and disclose that residual exposure. Alternatively, require enforced purchase restriction. Testnet status alone does not reconcile contradictory requirements.

**SHOULD — during DESIGN:** Resolve F-1/section 8 making session-state reads cut-able while O-2/A-9 require them. Define measurable timing for F-5’s “at once.” Separate implementation prescriptions—such as E-1’s transport architecture and E-3’s launch mechanics—from behavioral requirements, retaining intentional constraints explicitly.

Most requirements remain testable obligations; the blocking issues concern which acceptance behavior is actually permitted.
