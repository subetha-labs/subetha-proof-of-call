# Same answer, no proof bundle

A recorded testnet run (Base Sepolia testnet (eip155:84532), test USDC), 2026-12-04T09:05:10.668Z. Not live. Files: `record.json` (what the demo page reads) and `report.html` (the requester's task report), both written by `showcase/tools/record.ts`.

The other half of the controlled pair. The worker asked for the same paid call, never ran it, and handed in the answer text of pair-call-verified word for word. The requester had already paid the Router for the call; nothing was paid to the API. The copied values are from the earlier run, not from this one.

- Worker: a scripted worker (no language model) that requests a paid call, does not run it, and submits an answer copied from another run.
- Task: "Report the ETH mark price, the previous day price and the one-day change in percent."
- The worker's answer: "ETH mark price is 1548.8. The previous day price was 1569.7. The one-day change is -1.33 percent."
- Submitted quotes matched: 0 of 3. Paid calls verified: 0 of 1. Spent: 11000 of 24000 (atomic test USDC).

| Call | API | Verdict | Paid (atomic) | paymentId | Requester → Router | Router's credential → API |
|---|---|---|---|---|---|---|
| 1 | `GET https://provider-x402-base.subethalabs.com/v1/eth/snapshot` | call not verified (no result) | 11000 | `727e5ac8-e6cd-4663-a816-7dfc259e6a36` | [`0x96c5b422…47089a`](https://sepolia.basescan.org/tx/0x96c5b42244e04a5412b0d8cfa71ac6fb410e5182e70a696384541f090347089a) | none recorded |

Chain finality was not checked. What a task verdict does not say is listed in `record.json` (`verdict.notChecked`, `verdict.nonClaims`).
