# Video eighth draft, truth review 1

- Date: 2026-12-06
- Reviewer: Codex CLI, `codex exec --sandbox read-only -m gpt-6-astra`
- Input: `demo/VIDEO-SCRIPT-v8.draft.md`, `demo/video/NARRATION-v8.md`, cards O1 and O2 in `demo/video/cards.html`,
  the seventh draft as the base, `README.md`, `docs/SUBMISSION.md`, and the owner's private design note on the
  SubEtha protocol (zERC20 with x402; not in this repository, supplied as text)
- Verdict: **CHANGES REQUESTED**

## Findings (condensed)

1. **The payment-unlinking line overstated its status.** "SubEtha already lets an agent pay an API …" — the owner's
   design note (§8) describes the zERC20 x402 flow as a local, non-production PoC with testnet payment acceptance,
   verify, settle and finalize gated; the protocol's "on testnets" in `docs/SUBMISSION.md` does not establish this
   flow there.
2. **"No direct on-chain link" was absolute.** The supported mechanism is that the payment does not go to the
   provider's address (a one-time burn address, a later mint); say that, or "harder to trace".
3. **Card O2 could present paying each other as a current feature** under "Testnets only"; paying the worker is not
   built (`README.md`). Label it as vision and say what exists today.
4. **Card wording:** "Payments for agents, without the limits" is absolute; V5 still showed "private purchase"
   against the seventh draft's banned-word list.

Checked and passing: the cross-chain and payment-method line at its general level, "check each call it paid for",
the Continuity disclosure, P1/D3/E1/B1/C1, narration identical to the table, 392 words and about 3:43.

## Disposition

All four fixed: O1 now says "We're taking the limits off agent payments: payments that don't go straight from the
agent to the API, …" with each item's status on the card ("prototype", "open source, testnets", "new in this
hackathon, testnet") and the two limits in its footer; O2 labelled "Vision" with "Today: the requester pays for the
API calls; paying the worker is not built yet"; "without the limits" removed; V5 says "zkTLS purchase". The status
conflict between the note and `docs/SUBMISSION.md` is an open point for the owner. Round 2:
[video-v8-review2.md](video-v8-review2.md).
