# Nested hire on the public `/hire` service (2026-12-05 00:19 UTC)

One nested hire was started through the public API of <https://demo.subethalabs.com/hire> (`POST /api/hire` with
`"delegated": true`, the request the page's "Nested hire" checkbox sends; it was not clicked in a browser). The sponsored requester (operated by
SubEtha, with the team's Base Sepolia test USDC) hired `research.subetha-agents.eth`; that worker asked the requester
to hire the sub-worker `worker-01.subetha-agents.eth`; the requester resolved the sub-worker by ENS, paid its one call,
had it witnessed at <https://witness.subethalabs.com>, verified the proof itself, and handed the result to the top
worker, whose signed answer cites that call. The hire ended `done`.

File: `witness-hire-nested-20261205T0019Z-e0e4cab70a066b08fac0bdc4.json` is the page's own public answer
(`GET /api/hire/e0e4cab70a066b08fac0bdc4`), saved after the hire ended. It holds no private keys, tokens, payment-header values or
ownerKey values. The page: <https://demo.subethalabs.com/hire/e0e4cab70a066b08fac0bdc4>.

| | |
|---|---|
| Hire | `e0e4cab70a066b08fac0bdc4`, started 2026-12-05T00:19:17.927Z, mode `nested`, API offered: `hello` |
| Top worker | `research.subetha-agents.eth` = `0x3b206324A6237Ed7Dc5CA6F6694Bc7f895c49Bb3`; acceptance and answer signature valid as checked by the requester |
| Sub-worker | `worker-01.subetha-agents.eth` = `0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609` (Sepolia block 12272691); child `c-3d9a47c556b3f267904f57f3c9adb23f`, status answered, acceptance and answer signature valid as checked by the requester |
| Sub-worker's call 1 | `hello`, 2000 (0.002 test USDC: 1000 upstream, 1000 Router fee); policy pass, paid, witnessed `bundle_ready`, verified by the requester |
| Inbound tx | [0x15ff7d11…3a2f](https://sepolia.basescan.org/tx/0x15ff7d112cccbea9bbcf604d1cde2011f822d1ad5e2f2e11d1188983c1993a2f) |
| Outbound tx | [0x1b9f71ec…52d0](https://sepolia.basescan.org/tx/0x1b9f71ec560c4a821d659a333f87c27c81dfed90cce51e355a28845955b852d0) |
| Top worker's answer (untrusted) | "Sub-worker worker-01.subetha-agents.eth answered: hello reports message = hello, agent." |
| Claim | "hello reports message = hello, agent" cites (child, call 1): backed, quote matched |
| Budget tree | root used 2000 of 30000, 1 of 2 calls, 1 sub-worker; sub-worker used 2000 of 12000, 1 of 1 call |
| No-call contrast | none for a nested hire (stated on the page) |

The top worker made no paid call of its own, so its own summary counts 0 paid calls; the paid and verified call is the
sub-worker's, listed under `delegated.children` and charged to the root in the budget tree.

## Limits of this record

- The requester, the witness and both workers are operated by SubEtha. The call verification trusts SubEtha as the
  witness; it is not a trustless proof.
- "Backed" means the quote is a whole value of a response the requester decrypted itself. It does not say the answer
  is correct.
- The signature checks are the requester's. For a nested hire the saved record does not hold the exact signed answer
  text (it binds digests of the sub-worker results, which the page did not rebuild at the time), so the answer
  signatures cannot be re-checked from this file alone; the top worker's acceptance text and signature can. The page
  now rebuilds that text and shows the sub-worker's signed texts as well, so a current
  `GET /api/hire/e0e4cab70a066b08fac0bdc4` carries them.

## Reported by the operator (not in the JSON)

- Code on the demo host: subetha-proof-of-call `77b4ca3` (task/witness-integration), nested option switched on.
- Both workers ran deterministic brains (`sub-hire` and `scripted`); no model was involved in this hire.
- Both transactions had receipt status 1 when read from a Base Sepolia RPC; re-check them on the linked explorer pages.
- Payment scope written before paying: Base Sepolia test USDC only, at most 6 paid calls for this rollout. Used: 1 call,
  0.002 test USDC.
