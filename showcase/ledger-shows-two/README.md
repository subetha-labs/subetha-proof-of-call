# The answer mentions one call; the ledger shows two

A recorded testnet run (Base Sepolia testnet (eip155:84532), test USDC), 2026-12-04T09:04:29.676Z. Not live. Files: `record.json` (what the demo page reads) and `report.html` (the requester's task report), both written by `showcase/tools/record.ts`.

The worker made two paid calls and its answer and its own story speak of one. The requester's record lists both, because the list comes from the requester's ledger.

- Worker: a scripted worker (no language model); the wording of its answer is fixed for the demonstration, the values come from the responses of the run.
- Task: "Report the ETH mark price."
- The worker's answer: "I made one call, to the ETH snapshot. ETH mark price is 1550.3."
- Submitted quotes matched: 1 of 1. Paid calls verified: 2 of 2. Spent: 13000 of 24000 (atomic test USDC).

| Call | API | Verdict | Paid (atomic) | paymentId | Requester → Router | Router's credential → API |
|---|---|---|---|---|---|---|
| 1 | `GET https://provider-x402-base.subethalabs.com/v1/eth/snapshot` | call verified | 11000 | `d065de97-bfd0-48fa-b8bd-e494ae0dd7bd` | [`0x228e70b0…037d36`](https://sepolia.basescan.org/tx/0x228e70b0b61e314e1c91892181ab05ab256e0a4367ba83666ecb646f54037d36) | [`0x60815f8f…993a9f`](https://sepolia.basescan.org/tx/0x60815f8faec98c1321da1ebfb88a751da4c92137ee85f3d511e92d48e3993a9f) |
| 2 | `GET https://tollbooth-hello-testnet.sjwilliams8.workers.dev/hello` | call verified | 2000 | `5d29aa81-da24-4dae-b6b2-04a933d39257` | [`0x037d7d08…b91061`](https://sepolia.basescan.org/tx/0x037d7d08ac19262fbc69c7cf4be4a396fba841ad471e56118ff59ac786b91061) | [`0x065277ee…0fab1e`](https://sepolia.basescan.org/tx/0x065277ee8b88be9e5d98f1439335943d61ea99d6de419180cd53dc5ec60fab1e) |

Chain finality was not checked. What a task verdict does not say is listed in `record.json` (`verdict.notChecked`, `verdict.nonClaims`).
