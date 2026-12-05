# Walletless `/hire` on the public demo: two hires (2026-12-04 18:01 and 18:03 UTC)

Two hires were run from a browser on <https://demo.subethalabs.com/hire>, the page that needs no wallet: the
sponsored requester (operated by SubEtha, with the team's Base Sepolia test USDC) hired the ENS worker
`research.subetha-agents.eth` through the public witness <https://witness.subethalabs.com>, paid each call the worker
asked for, had it executed and witnessed there, verified each proof itself and compared the worker's quotes with the
responses it decrypted. Both hires ended `done` with every call verified and every quote matched.

Files: `witness-hire-20261204T1801Z-hire1-155cf60c4d34e70a4af7dfa7.json` and
`witness-hire-20261204T1801Z-hire2-7ea53ed9aaa28e93a892151b.json` are the page's own public answers
(`GET /api/hire/<id>`), saved after each hire ended. They hold no keys, tokens, payment headers or ownerKey values.
They predate the witness `nonClaims` lines added afterwards (their `nonClaims` is the task list of the local flow;
the same points are in their `disclosures`).

Sources: ids, start times, ENS snapshots, calls, amounts, signature checks, quote matches and transaction links are in
the two JSON files. The end times and the timing breakdown, the transaction statuses and the refusal checks below come
from the operator's deployment log on the demo host (not committed; it holds host paths); the transaction statuses can
be re-checked on the linked explorer pages.

## Setup

- Demo host: subetha-proof-of-call `d144566` (task/witness-integration), `/hire` switched on with `/api/hire`
  answering `enabled`. Witness Router principal `witness-public`, recipient `0x72c3dE7fE16DF7f2462fC724e0b42db79F0C7689`.
- Caps per hire (the same for every visitor): at most 2 calls, 0.012 test USDC per call, 0.03 in total; a 20-minute
  mandate.
- Payment scope (written before paying): Base Sepolia test USDC only, this witness Router, at most 6 paid calls for
  this testing. Used: 2 hire calls (plus one demo run on another page, not part of this record).
- Contrast: the local labelled no-call worker (no ENS name, no signature, run by the demo service) hands in the hired
  worker's answer and claims word for word without asking for any paid call.

## Results

| | Hire 1 | Hire 2 |
|---|---|---|
| Id | [`155cf60c4d34e70a4af7dfa7`](https://demo.subethalabs.com/hire/155cf60c4d34e70a4af7dfa7) | [`7ea53ed9aaa28e93a892151b`](https://demo.subethalabs.com/hire/7ea53ed9aaa28e93a892151b) |
| APIs offered | eth-snapshot, hello | hello |
| Started → done | 18:01:16.8 → 18:01:53 UTC (about 36 s; paid call to verified 18:01:21 → 18:01:46) | 18:03:17.1 → 18:03:52 UTC (about 35 s; worker planning about 25 s) |
| ENS snapshot (Sepolia) | block 12270997, address `0x3b206324A6237Ed7Dc5CA6F6694Bc7f895c49Bb3` | block 12271007, same address |
| Challenge signature (before any quote or payment) | valid (signer = the name's address record) | valid |
| Worker acceptance / answer signature | valid / valid | valid / valid |
| Calls | 1: eth-snapshot, 0.011 test USDC (upstream 0.010 + Router fee 0.001) | 1: hello, 0.002 test USDC (upstream 0.001 + Router fee 0.001) |
| Call verdict | paid, witnessed (`bundle_ready`), **verified** by the requester | paid, witnessed, **verified** by the requester |
| Quotes matched | **6 of 6** (fetched-at time, mark price, previous-day price, 24h change absolute and percent, 24h volume) | **3 of 3** (`hello, agent`, generated-at time, version) |
| No-call contrast, same answer | **0 of 6** matched, nothing paid | **0 of 3** matched, nothing paid |

Transactions (Base Sepolia, both legs `success`):

| Call | Requester → Router | Router → API |
|---|---|---|
| Hire 1, eth-snapshot, 11000 atomic in / 10000 out | [0x41ff64b9…2720](https://sepolia.basescan.org/tx/0x41ff64b948704d2b442b4a5a496358c7fc29a748dce87df21ecece5fe5fb2720) | [0x6bcc77b7…07e5](https://sepolia.basescan.org/tx/0x6bcc77b73982458102bf4ac0bbd6707b80814c2efc15c38be1208086b2b307e5) |
| Hire 2, hello, 2000 atomic in / 1000 out | [0x52926549…9306](https://sepolia.basescan.org/tx/0x529265497359d5622045ae2327c93ddc9fc2c854da35af5f1c2aa6df231d9306) | [0x6da67ed5…428b](https://sepolia.basescan.org/tx/0x6da67ed55f1b1ec3017095918c09422e3efd6a4bef8ecab9b4cdbcc49545428b) |

The worker chose eth-snapshot only in hire 1, although hello was also allowed. The answers are untrusted text: only
the quoted values were compared with the verified responses; the sentences around them were not checked.

## Refusals checked on the same deployment (no payment)

- A name outside the sponsored list → `403 not_sponsored` before anything is resolved or reserved.
- A duplicated API, or three APIs → `400 bad_apis`; an API not in the witness catalogue → `400 api_not_in_catalogue`.
- Resolving a name with no agent record → `422` with a fixed reason code (`ens_name_not_found`,
  `ens_no_agent_context`); markup, bidirectional-override characters or a non-ENS domain → `400 ens_name_invalid`.
- A third hire from the same address within the hour → `429`.

## What this record does not show

It shows the protocol and the record on SubEtha's own deployment, not independence of the parties: SubEtha runs the
witness (gateway, executor, Router and Verifier), the sponsored requester and the worker. SubEtha's executor sees
each request and response in plaintext; the Verifier sees the request, including its payment header, but not the
response body. Verification is a statement to a requester who trusts SubEtha as the witness. The ENS signature says
only that the key the name resolved to accepted the task and signed the answer. Chain finality was not checked.
