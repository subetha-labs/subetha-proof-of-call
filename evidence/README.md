# evidence/

Records of real runs: transaction hashes with explorer links, the verdict of each call (Router checks, local decryption result, settlement references, the three amounts, the non-claims) and the requester's budget ledger. No payment header values, no private keys, no ownerKey, no order preimages, no local paths.

A file named `synthetic-*` comes from a run with the lab fixture CA and no funds; `testnet-*` from a run with public PKI on Base Sepolia.

## testnet-20261204-delegation.json

Base Sepolia, 2026-12-04 (UTC 2026-12-03 22:16–22:21), requester and worker as two separate processes exchanging only the hand-off directory, pre-existing Router unchanged at `66d1877`, TLS mode proxy, public PKI.

| Run | Result | Transactions |
|---|---|---|
| Call outside the mandate | Refused before payment (`api_not_allowed`); nothing signed, no purchase at the Router | none |
| Allowed call (call 1) | **verified**: Router `delivered_private` for this intent, target and request line; requester decrypted the 326-byte response with its own key; the worker's report references the same response | inbound [`0xadaf9380…60ed`](https://sepolia.basescan.org/tx/0xadaf9380055898aee2f22e0ff5d7d6b309ee2cbceea959f8856458b13f6f60ed), outbound [`0xab80f079…4006`](https://sepolia.basescan.org/tx/0xab80f079daaf712b6cceb7174c76b59af00c81b6cdb17b53d65176228d6a4006) |
| Cheating worker (call 2) | **unverified** (`no_bundle`); the Router closed the session as `unknown (private_session_timeout)`; the call still counts as spent | inbound [`0x3342401b…3a8b`](https://sepolia.basescan.org/tx/0x3342401b5baa75f58806b6945408e2695b3e49cc5635f91996fa3e5bc5c93a8b); the upstream credential was issued and not used |

Spent by the requester: 4000 atomic test USDC (0.004). Paid by the Router upstream: 1000 atomic.

The first `verify` of call 1 printed `unverified`: the tool read the Router's status through the Router client's narrowed view, which drops the `private` section. That was a bug in this repository (fixed in `8ecf2d6`); the same call verified on the next run. Both verdict lines are in the ledger.

The verdicts in this file are saved outputs of the tool as it was at that run. They are a record, not an independent cryptographic verification of the run, and they predate checks added afterwards (the offer recipient and route-binding checks before signing, the `receiptRecorded` Router check, the worker's final-order checks); a verdict produced today has the additional `router.receiptRecorded` field. The flow has not been re-run on testnet since those changes.
