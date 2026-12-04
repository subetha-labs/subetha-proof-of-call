# Worker identity through ENS (requirements and design, v1)

Written 2026-12-04, during the event. Scope: the Proof of Call flow of this repository. No Router or zkTLS lab change.

## 1. Why

A verdict says which API was called. It did not say **who** the requester hired: the mandate carried a free label
(`worker: "agent-b"`), the worker was whoever could read the hand-off directory, and nothing a third party could look
up tied the result to an agent. An ENS name closes that gap with three things ENS already provides:

- **a name the requester can hire by** (the mandate names `worker.example.eth`, not an address),
- **records that say what the agent is and where to reach it** (ENSIP-26 `agent-context`, `agent-endpoint[...]`),
- **an address the worker has to answer for** (it signs each result with the key the name resolves to).

## 2. Requirements

| # | Requirement |
|---|---|
| E-1 | The requester can name the worker by ENS name when it writes the mandate. Nothing about the worker is configured by address. |
| E-2 | Before the mandate exists (so before any payment), the requester resolves the name on the configured chain (Sepolia by default, Mainnet allowed): the address record, `agent-context` and `agent-endpoint[web]`, `agent-endpoint[a2a]`, `agent-endpoint[mcp]`. |
| E-3 | The hire is refused, with a fixed reason and nothing written, when the name is not a valid ENS name, does not resolve to an address, has no `agent-context`, or has no usable `agent-endpoint[web]` (an `https` URL). A resolver that cannot be reached is a refusal too, never a silent fallback. |
| E-4 | What was resolved (name, chain, address, records, the block number of the read) is stored inside the mandate. Later steps use the stored values; they do not resolve again. |
| E-5 | When the mandate names a worker by ENS, the worker's result must carry a signature by the resolved address over the task id, the call number, and the digests of the proof bundle, the deliverable text and the response. A missing signature, a signature by another key, or a signature over other values makes the call **not verified** (`worker_signature_missing`, `worker_signature_invalid`), whatever the Router says. |
| E-6 | A signature made for one task or call cannot be used for another (the signed text contains both). |
| E-7 | The worker's identity key lives in the worker's home and is read from a file. The requester never holds it; the worker still holds none of the requester's keys. |
| E-8 | The verdict and the HTML report name the worker by ENS name and show the resolved records and the signature check. |
| E-9 | The requester can write a **public record** of a call (no secret in it): the worker's signed result claim plus the public part of the verdict. The worker publishes such records under its `agent-endpoint[web]`. |
| E-10 | A static page takes an ENS name as input, resolves it in the browser, reads the published records from the endpoint named in the record, checks each signature against the resolved address, and shows the result. Nothing in the page is specific to one name. |
| E-11 | Without an ENS name in the mandate every existing behaviour, file format and test is unchanged. |

## 3. Design

### 3.1 Formats (additions only)

- `Mandate.workerIdentity` (optional): `{ ensName, chainId, address, agentContext, endpoints: { web, a2a?, mcp? }, resolvedAtBlock, resolvedAtMs }`.
  `ensName` is the normalized name (ENSIP-15). `chainId` is `11155111` or `1`.
- `WorkResult.identity` (optional): `{ scheme: "eip191-v1", signer, signature }`.
- `Verdict.worker` (optional): `{ ensName, address, signatureValid, signer? }`.
- Public record (`subetha-proof-of-call-record-v1`) and index (`subetha-proof-of-call-index-v1`): see `packages/protocol/src/identity.ts`.

### 3.2 The signed text

EIP-191 `personal_sign` over this UTF-8 text (one value per line, `none` when a digest is absent):

```
SubEtha Proof of Call - worker result v1
task: <taskId>
call: <callNumber>
bundle sha256: <64 hex | none>
deliverable sha256: <64 hex>
response sha256: <64 hex | none>
```

The requester recomputes the text from its own inputs: the task id and call number of its call record, the sha256 of
the bundle bytes it read, the sha256 of the deliverable text it read, and the response digest the result carries. It
then recovers the signer and compares it with `workerIdentity.address`. The worker's `signer` field is not trusted.

### 3.3 Where the check sits

`verify` decides in this order: order already verified → worker output missing or malformed → **worker signature**
(only when the mandate has `workerIdentity`) → the Router's checks → the requester's own decryption. A failed
signature check never skips the later evidence gathering; it only fixes the reason.

### 3.4 Resolution

`agents/requester/src/ens.ts` talks to a small client interface (`getEnsAddress`, `getEnsText`, `getBlockNumber`) so
the refusal paths are tested without a network. The real client is viem's public client on Sepolia (or Mainnet) with
the library's Universal Resolver address; `ENS_RPC_URL` and `ENS_UNIVERSAL_RESOLVER` override the transport and the
address. ENS calls its test chain names "Sepolia ENSv2"; no ENSv2-only feature is required to read.

### 3.5 Publishing and the live page

- `requester publish --call N --out DIR` writes `DIR/<taskId>/call-<N>.json` and updates `DIR/index.json`.
- The worker's operator serves `DIR` at `<agent-endpoint[web]>/proof-of-call/`.
- `docs/live/` is the page (static; viem bundled into `app.js` with esbuild, no runtime CDN). Input: an ENS name and a
  chain. Steps in the browser: normalize → resolve address and agent records → fetch `proof-of-call/index.json` from
  the endpoint in the record → fetch each record → rebuild the signed text → recover the signer → compare with the
  resolved address. States: name not found, no agent records, no published records, signature does not match the
  name, signature matches.

## 4. What this adds to a verdict, and what it does not

Adds: **the key behind `<name>` signed this result**, and the result is bound to the proof bundle the Router's
Verifier accepted. So a verified call reads "`<name>` returned a proof that the API you named was called".

Does not add: who operated the machine that ran the TLS session (the name's key holder vouches for the bundle; the
bundle itself does not carry the name); that the name's records are true (they are the name owner's statements); the
requester's verdict to a third party (the public record carries the requester's verdict as the requester reported it,
with the settlement references to check; only the worker's part is signed).

## 5. Tests

Resolution refusals with a mocked client; signature binding (other signer, changed digest, another task, another
call); verdict reasons; unchanged behaviour without an ENS name; report rendering and escaping of the records; the
page's verification function as a unit; the public record carries no private field.
