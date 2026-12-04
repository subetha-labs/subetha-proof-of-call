# Same answer, call verified

A recorded testnet run (Base Sepolia testnet (eip155:84532), test USDC), 2026-12-04T09:02:36.432Z. Not live. Files: `record.json` (what the demo page reads) and `report.html` (the requester's task report), both written by `showcase/tools/record.ts`.

One half of a controlled pair. The worker made the paid call under the Verifier and returned the proof bundle. The other half (pair-no-proof-bundle) hands in the same answer text without a proof bundle. The wording of the answer is fixed for the demonstration; the values are those of this run.

- Worker: a scripted worker (no language model); the wording of its answer is fixed for the demonstration, the values come from the responses of the run.
- Task: "Report the ETH mark price, the previous day price and the one-day change in percent."
- The worker's answer: "ETH mark price is 1548.8. The previous day price was 1569.7. The one-day change is -1.33 percent."
- Submitted quotes matched: 3 of 3. Paid calls verified: 1 of 1. Spent: 11000 of 24000 (atomic test USDC).

| Call | API | Verdict | Paid (atomic) | paymentId | Requester → Router | Router's credential → API |
|---|---|---|---|---|---|---|
| 1 | `GET https://provider-x402-base.subethalabs.com/v1/eth/snapshot` | call verified | 11000 | `32cb3fb4-c53f-4f4a-8ede-b70c3e8da186` | [`0x91160111…babe0c`](https://sepolia.basescan.org/tx/0x91160111dd248e0ad48c060a414df092c7978a46fb22f58905b22e5a86babe0c) | [`0x09bc3c67…91e5b1`](https://sepolia.basescan.org/tx/0x09bc3c6738c1c99c3f33e0861a428996d3ac2ebc6c4daabdb6e71c901391e5b1) |

Chain finality was not checked. What a task verdict does not say is listed in `record.json` (`verdict.notChecked`, `verdict.nonClaims`).
