// Buy an upstream payment credential from the SubEtha Router's public testnet "credential handover" entry with an
// UNMODIFIED standard x402 client, then call the upstream API yourself with the credential you received.
//
//   node buy.mjs describe                     read the entry's description (no key, no payment)
//   BUYER_KEY_FILE=<file> node buy.mjs buy    pay in zUSDC on Base Sepolia (testnet), then call the upstream
//
// The key is read from a file (or BUYER_PRIVATE_KEY) and never printed. The order value (your retrieval secret) and
// the payment header are not printed either. Testnet only.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";

const ROUTER = process.env.ROUTER_URL ?? "https://router.subethalabs.com";
const NETWORK = "eip155:84532"; // Base Sepolia
const ZUSDC = "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f"; // zUSDC on Base Sepolia (public constant)
// Any public x402 GET API that accepts Base Sepolia USDC (scheme "exact") for at most 0.01 USDC works here.
const UPSTREAM = process.env.UPSTREAM_URL ?? "https://tollbooth-hello-testnet.sjwilliams8.workers.dev/hello";
const MAX_PER_PAYMENT = process.env.MAX_ZUSDC_ATOMIC ?? "13000"; // upstream (<= 10000) + the Router's flat fee (3000)

if (process.argv[2] === "describe") {
  const response = await fetch(`${ROUTER}/x402/v1/handover`);
  console.log(response.status, JSON.stringify(await response.json(), null, 2));
  process.exit(0);
}
if (process.argv[2] !== "buy") {
  console.error("usage: node buy.mjs describe | buy");
  process.exit(2);
}

const keyText = process.env.BUYER_KEY_FILE ? readFileSync(process.env.BUYER_KEY_FILE, "utf8") : process.env.BUYER_PRIVATE_KEY;
if (!keyText) {
  console.error("set BUYER_KEY_FILE (a file holding a testnet private key) or BUYER_PRIVATE_KEY");
  process.exit(2);
}
const account = privateKeyToAccount(keyText.trim());

// The standard client, with no hooks. zUSDC is not in its default asset list, so it is allowed explicitly, with a cap.
const client = x402Client.fromConfig({
  schemes: [{ network: NETWORK, client: new ExactEvmScheme(account) }],
  spendControls: { allowedAssets: [{ network: NETWORK, asset: ZUSDC, maxAmountPerPayment: MAX_PER_PAYMENT }] },
});
const payingFetch = wrapFetchWithPayment(fetch, client);

// You create the order value. It is the only thing that lets you fetch the credential again later: keep it private.
const order = randomBytes(32).toString("hex");
const url = `${ROUTER}/x402/v1/handover/zusdc/${order}/${Buffer.from(UPSTREAM, "utf8").toString("base64url")}`;

const bought = await payingFetch(url); // 402 -> sign once -> 200
const body = await bought.json();
console.log("router:", bought.status, body.status ?? body.reason ?? "", "paymentId:", bought.headers.get("x-router-payment-id") ?? body.paymentId ?? "");
if (bought.status !== 200 || !body.header) process.exit(1);

// The Router sent no paid request upstream. You present the credential yourself.
const upstream = await fetch(UPSTREAM, { headers: { [body.header.name]: body.header.value } });
const receipt = upstream.headers.get("payment-response");
console.log("upstream:", upstream.status, receipt ? JSON.stringify(decodePaymentResponseHeader(receipt)) : "(no receipt header)");
console.log("upstream body:", (await upstream.text()).slice(0, 300));
