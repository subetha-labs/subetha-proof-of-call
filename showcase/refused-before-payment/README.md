# Refused before payment

A recorded testnet run (Base Sepolia testnet (eip155:84532), test USDC), 2026-12-04T09:04:38.485Z. Not live. Files: `record.json` (what the demo page reads) and `report.html` (the requester's task report), both written by `showcase/tools/record.ts`.

The worker asked to be paid for an API that the mandate does not name. The requester refused before signing anything: no payment, no transaction.

- Worker: a scripted worker (no language model); the wording of its answer is fixed for the demonstration, the values come from the responses of the run.
- Task: "Report the ETH mark price."
- The worker's answer: "I asked to be paid for a call to api.example.org, which is not an API of this task. The requester did not pay for it, so I have no data to report."
- Submitted quotes matched: 0 of 0. Paid calls verified: 0 of 0. Spent: 0 of 24000 (atomic test USDC).
- Refused before payment: `api.example.org/v1/price` (api not allowed)

No paid call.

Chain finality was not checked. What a task verdict does not say is listed in `record.json` (`verdict.notChecked`, `verdict.nonClaims`).
