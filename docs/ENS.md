# Hiring a worker by ENS name

Status: implemented on the branch `ens-identity`, tested without a network (mocked resolver) and against live ENS for
the read paths. **Not yet run end to end with a registered name**: no name has been registered for this project, and
the live page is not hosted yet. See "What is left" at the end.

## What ENS adds

Before this, the mandate carried a free label for the worker, and a verdict said which API was called but not who
was hired. With an ENS name:

| Step | Without ENS | With ENS |
|---|---|---|
| Hiring | `--worker agent-b` (a label) | `--worker-ens worker.example.eth`: the requester resolves the name's address and its ENSIP-26 records (`agent-context`, `agent-endpoint[web]`) and **refuses to hire, before any payment,** a name that does not resolve or does not present itself as an agent |
| Result | unsigned | the worker signs every result with the key of the address its name resolves to; the signature covers the task, the call and the digests of the proof bundle, the report and the response |
| Verdict | "the worker called the API you named" | "`worker.example.eth` returned proof that the API you named was called"; a missing or foreign signature makes the call **not verified** |
| Discovery | none | the worker publishes its records under the URL in its own `agent-endpoint[web]` record; anyone can type the name into the live page and check, in the browser, which records the name's key really signed |

Nothing is configured by address: the requester is given a name, and everything else comes from resolution.

## Try the read side now (no name needed)

```bash
npm run requester -- mandate --home /tmp/poc-ens-home --task demo-ens --worker-ens vitalik.eth --ens-chain mainnet --profile p --inbound-network eip155:84532 --inbound-asset 0x036CbD53842c5426634e7929541eC2318f3dCF7e --api GET:api.example.com/v1/price --upstream-network eip155:84532 --upstream-asset 0x036CbD53842c5426634e7929541eC2318f3dCF7e --upstream-pay-to 0x9014000000000000000000000000000000006fE1 --upstream-max 1000 --per-call-max 2000 --total-max 6000 --max-calls 3 --ttl-seconds 600
```

This is refused with `ens_no_agent_context` and writes nothing: the name resolves, but it publishes no agent records.

## Set up a worker name (Sepolia)

1. **Register a name.** Open <https://sepolia.app.ens.domains>, connect a wallet that holds Sepolia ETH (for gas),
   and register a `.eth` name. The Sepolia registrar takes its fee in a test token (`MockUSDC`, which anyone can
   mint; the app walks through it). Create a subname for the worker if you want a fleet under one name.
2. **Create the worker's key** and keep it in a file readable only by the worker (`chmod 600`). Its address is what
   the name will resolve to.
3. **Set the records** (dry run first; it prints the calls and sends nothing):

   ```bash
   npm run ens:set-records -- --name worker.example.eth --address 0xWORKER --context "I run paid API calls under a Proof of Call mandate." --web https://example.org/agents/worker/
   ```

   Add `--send` with `ENS_OWNER_KEY_FILE` pointing at the name owner's key file to broadcast one transaction. The
   helper uses the ENSv2 resolver setters (`setAddress`, `setText`). The same records can be set in the ENS app.
4. **Run the worker with its key:** `export AGENT_WORKER_IDENTITY_KEY_FILE=<file>` before `npm run worker -- work …`.
5. **Hire by name:** add `--worker-ens worker.example.eth` to `requester mandate` (replaces `--worker`). The rest of
   the flow is unchanged; `verify` now also checks the signature, and `report` shows the name and its records.
6. **Publish:** `npm run requester -- publish --call 1 --out <dir>` writes `<dir>/<task>/call-1.json` and
   `<dir>/index.json`. Serve `<dir>` at `<agent-endpoint[web]>/proof-of-call/`.

Environment: `ENS_RPC_URL` (an HTTPS JSON-RPC endpoint of the ENS chain; a public one is used by default) and
`ENS_UNIVERSAL_RESOLVER` (only to override the library's address).

## The live page

`docs/live/` is a static page (`index.html` + `app.js`, built with `npm run build:live`; no CDN at run time). Input:
an ENS name and a chain. In the browser it resolves the name, shows the address and the agent records, fetches the
records from the endpoint in the name's record, rebuilds the signed text for each record, recovers the signer and
compares it with the resolved address. `?name=<name>&chain=sepolia` prefills the form; nothing is specific to one
name.

A record card says **Verified** only when both hold: the name's key signed the result, and the requester's published
verdict is `verified`. The first is checked in the browser; the second is the requester's statement, shown with the
settlement transactions.

## What this claims, and what it does not

Claims: the key of the address `<name>` resolved to (at the block stored in the mandate) signed this result, and the
result is bound by digest to the proof bundle the Router's Verifier accepted.

Does not claim: who operated the machine that ran the TLS session; that the name's records are true; the requester's
verdict to someone who does not trust the requester or the Router. The full list is in `specs/ens-identity.md`.

## What is left before this can be submitted for the ENS prize

- Register a Sepolia name (and optionally a Mainnet one), set the records, and run one hired call end to end with it.
- Host `docs/live/` (GitHub Pages from `/docs` on the branch that carries it) and the worker's published records.
- Put the name and the live link into `docs/SUBMISSION.md`.
