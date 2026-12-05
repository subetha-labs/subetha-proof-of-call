# Variant D gate: real nested hire (research -> worker-01), 20261204T214337Z

Code: task/delegated-d 578b85a + quote-id fix (this commit). Requester: `poc serve` on the owner's Mac; the commander CLI exited right after `poc serve submit`.

| | |
|---|---|
| Task | `task-626bbe337430` (delegated, maxChildren 1) |
| W1 | research.subetha-agents.eth = 0x3b206324A6237Ed7Dc5CA6F6694Bc7f895c49Bb3 (ENS block 12271998); acceptance valid, answer valid |
| W2 | worker-01.subetha-agents.eth = 0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609 (ENS block 12271998); child `c-9f57ca58bf0e8760acc3f430a4626b89`, status answered, acceptance True, answer signature True |
| Child call 1 | hello, 2000 atomic, zkTLS **verified**, paymentId 0fab6f53-989b-495f-a299-15cb7b31a61b |
| Inbound tx | [0x7e231443dee7a9716ea25bf41974c47e3012adcfe217c1ba73f2ec9dfa6f48d7](https://sepolia.basescan.org/tx/0x7e231443dee7a9716ea25bf41974c47e3012adcfe217c1ba73f2ec9dfa6f48d7) status 1: payer -> Router 2000 |
| Outbound tx | [0x1de2ccccab0482679b2fc9ab5fa3bcc6c33496a2799226bcdf7bef31b0e8382a](https://sepolia.basescan.org/tx/0x1de2ccccab0482679b2fc9ab5fa3bcc6c33496a2799226bcdf7bef31b0e8382a) status 1: Router -> hello payTo 1000 |
| W1 answer (untrusted) | Sub-worker worker-01.subetha-agents.eth answered: hello reports message = hello, agent. |
| Claim | "hello reports message = hello, agent" cites (c-9f57ca58bf0e8760acc3f430a4626b89, call 1): **backed** at ['data.message'] |
| Tree usage | root used {'consumed': '2000', 'calls': 1, 'children': 1} of 6000; child used {'consumed': '2000', 'calls': 1, 'children': 0} of 3000 |
| `poc audit` | **0 disagreements** (tree ok, child call re-derived verified, quotes all matched) |
| Timing | submit 21:43:37 -> child bound 21:43:41 -> call started 21:43:46 -> VERIFIED 21:44:12 -> child ended 21:44:13 -> done by 21:44:15 (about 36 s) |

## Finding fixed during the gate
The first attempt, `task-8ebe6420ec01` (inbound [0x72875eaf38aa...](https://sepolia.basescan.org/tx/0x72875eaf38aa1b6b8c106f96d6c37ea19879930b0891fd1ac06b95484e59c382), outbound [0x7183640a30cb...](https://sepolia.basescan.org/tx/0x7183640a30cbd686b6a6146e002e9933d5b3a90f4670bf75758c5c257560dbdd)), ran the same flow successfully, but the strict tree-journal reader refused its `tree_reserved` line. The real Router's quote id is `0x` + 64 hex, and the parser allowed only 64-character ids. Fix: `QUOTE_ID` in `packages/protocol/src/delegated.ts`, and the writer validates each event before appending (`budget-tree.ts`). Tests: `tests/delegated-protocol.test.ts`, `tests/integration/delegated-tree-writer.test.ts`. Codex `gpt-6-astra` read-only review: round 1 APPROVE (SHOULD and NIT applied), round 2 APPROVE.

Paid in this gate: 2 calls, 0.004 test USDC, within the scope of 4. No secrets in this file.
