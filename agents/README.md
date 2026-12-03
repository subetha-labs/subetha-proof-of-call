# agents/

Two separate command-line tools. They are separate processes with separate home directories and exchange only files in a hand-off directory.

| | Requester (A) — `agents/requester` | Worker (B) — `agents/worker` |
|---|---|---|
| Commands | `mandate`, `task`, `plan-call`, `verify`, `ledger` | `work` |
| Talks to the Router API | yes (quote, purchase, attest, status, record) | **never** |
| Holds | funding key (environment only), decryption key, Router `ownerKey`, mandate, ledger | none of the requester's keys; one bearer payment header per call; both its own copy and the copy in the shared hand-off directory are removed when it is done with the call, success or failure |
| Reads the API response | by decrypting the proof bundle with its own key | in plaintext, as the TLS client |
| Environment | Router location and credentials, funding key, lab binary and SRS | lab binary and SRS only |

Source map:

- `requester/src/policy.ts` — the mandate check on the Router's quote (pure function)
- `requester/src/ledger.ts` — append-only budget ledger; a reservation is written before signing and never removed
- `requester/src/plan-call.ts` — keygen, intent, quote, policy check, reservation, signing, purchase, final order, hand-off
- `requester/src/verify.ts` — attest, status and record from the Router, local decryption with `--intent` and `--release`
- `requester/src/verdict.ts` — the verdict; takes no statement from the worker
- `requester/src/router.ts` — the run-time import of the pre-existing Router modules
- `worker/src/work.ts` — TLS session under the Verifier, proof, report

Run them with `npm run requester -- <command>` and `npm run worker -- work --call N`. See [../demo/README.md](../demo/README.md).
