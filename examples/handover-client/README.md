# Handover client example

The smallest way to try the Router's **credential handover** entry, which is live on the public testnet Router:

<https://router.subethalabs.com/x402/v1/handover>

You pay the Router with an unmodified standard x402 client (`@x402/fetch` + `@x402/evm`, no hooks). The Router returns a payment credential for the upstream API you named. You then call that API yourself with the credential. The Router sends no paid request upstream.

## Read the description (no key, no payment)

```sh
cd examples/handover-client
npm install
node buy.mjs describe
```

Or simply `curl https://router.subethalabs.com/x402/v1/handover`.

## Buy once (testnet)

You need a Base Sepolia account holding test **zUSDC** (`0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f`). No ETH is needed: the payment is a signed authorization, and a facilitator pays the gas.

```sh
BUYER_KEY_FILE=<file holding a testnet private key> node buy.mjs buy
```

Expected output: `router: 200 credential_issued`, then `upstream: 200` with a receipt whose `payer` is the Router's sending address, then the API's body.

What happens:

1. The client `GET`s `/x402/v1/handover/zusdc/{order}/{target}`. `order` is 64 hex characters that you generate; `target` is the upstream URL in base64url.
2. The Router reads the upstream's price, adds its flat fee (0.003 zUSDC) and answers `402` with one offer.
3. The client signs once and repeats the request. The Router settles the payment, signs one upstream credential and answers `200` with the header to send (`header.name`, `header.value`).
4. You send that header to the upstream API.

A plain `GET` of the same URL returns the same credential again until it expires, so keep the `order` value private: it is the retrieval secret.

Optional variables: `UPSTREAM_URL` (any public x402 `GET` API that accepts Base Sepolia USDC, scheme `exact`, at most 0.01 USDC), `MAX_ZUSDC_ATOMIC` (the client's own spending cap, default `13000`), `ROUTER_URL`.

This example was run against the public Router on 2026-12-04 (see `evidence/README.md`, "example client").
