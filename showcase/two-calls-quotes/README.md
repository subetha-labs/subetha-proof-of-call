# Two verified calls, quoted values

A recorded testnet run (Base Sepolia testnet (eip155:84532), test USDC), 2026-12-04T09:03:09.526Z. Not live. Files: `record.json` (what the demo page reads) and `report.html` (the requester's task report), both written by `showcase/tools/record.ts`.

Two paid calls, both verified, and five submitted quotes that all match. The last claim is false on purpose: it quotes a real value of the response (the previous day price) inside a sentence that states the opposite direction of the move. The quote matches; the meaning of the sentence is not checked. The sentence about the larger move is the worker's own comparison and is not a claim.

- Worker: a scripted worker (no language model); the wording of its answer is fixed for the demonstration, the values come from the responses of the run.
- Task: "Report the ETH and SOL mark prices and one-day changes in percent, and say which had the larger move."
- The worker's answer: "ETH mark price is 1550.7, a one-day change of -1.21 percent. SOL mark price is 67.042, a one-day change of 0.17 percent. ETH had the larger move in percent. ETH rose from its previous day price of 1569.7."
- Submitted quotes matched: 5 of 5. Paid calls verified: 2 of 2. Spent: 22000 of 24000 (atomic test USDC).

| Call | API | Verdict | Paid (atomic) | paymentId | Requester → Router | Router's credential → API |
|---|---|---|---|---|---|---|
| 1 | `GET https://provider-x402-base.subethalabs.com/v1/eth/snapshot` | call verified | 11000 | `23fa9d21-b2ff-4b72-8689-1575a5b7f61b` | [`0x4eaba3cf…0dbcf5`](https://sepolia.basescan.org/tx/0x4eaba3cfbc498883b3881f799c17c87fb9839e21852d8fcd2fb9f772190dbcf5) | [`0x856b9a17…74269f`](https://sepolia.basescan.org/tx/0x856b9a17b1ffae7014d99b37ce282f15c29fefde8cf825368c6deea97a74269f) |
| 2 | `GET https://provider-x402-base.subethalabs.com/v1/sol/snapshot` | call verified | 11000 | `0cad3f34-7f2a-4f7f-97c7-a8a2569ade1d` | [`0x38ed55bf…220294`](https://sepolia.basescan.org/tx/0x38ed55bfda5ce393ed2aeb2ab3813a75dc16f3f7b9e798c517a5343baa220294) | [`0x751d50ea…c6517a`](https://sepolia.basescan.org/tx/0x751d50eacd38ba7d8a4d4eca53e41c2b4017dd3ea61a71d4237b56818bc6517a) |

Chain finality was not checked. What a task verdict does not say is listed in `record.json` (`verdict.notChecked`, `verdict.nonClaims`).
