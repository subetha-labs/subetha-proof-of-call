/**
 * Task A2 of specs/requester-executor-tasks.md: the non-claims of requester-executor mode and of a zUSDC payment, the
 * inbound-asset table, the zUSDC pin and the lifetime bound of design 14.3 (units: design 3.7). Every string is
 * compared with a literal: changing one is a change of what a verdict says.
 */
import { describe, expect, it } from "vitest";

import {
  callNonClaims,
  COMMON_OPERATOR_NON_CLAIM,
  ENS_SIGNATURE_NON_CLAIM,
  inboundAssetOf,
  isChecksumAddress,
  MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS,
  MIN_ZUSDC_AUTHORIZATION_REMAINING_MS,
  NON_CLAIMS,
  parseInboundRecord,
  REQUESTER_EXECUTOR_CALL_NON_CLAIMS,
  REQUESTER_EXECUTOR_NON_CLAIMS,
  TASK_NON_CLAIMS,
  taskNonClaims,
  WITNESS_CALL_NON_CLAIMS,
  WITNESS_NON_CLAIMS,
  ZUSDC_NON_CLAIMS,
  ZUSDC_PIN,
  ZUSDC_VERIFIED_NON_CLAIMS,
  ZUSDC_VERIFIED_RECIPIENT_NON_CLAIM,
  zusdcAuthorizationLifetimeOk,
  zusdcRemainingLifetimeMs,
  type InboundPin,
  type InboundRecord,
  type RecipientCheck,
  type Verdict,
} from "../packages/protocol/src/index.js";

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const ZUSDC = "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f";
const RECIPIENT = "0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB";

describe("non-claims of requester-executor mode (design 8.2)", () => {
  it("are the five frozen lines, the fourth being the witness trust line", () => {
    expect(REQUESTER_EXECUTOR_NON_CLAIMS).toEqual([
      "that the request stayed private from SubEtha: SubEtha's Verifier sees the full request, including its payment header, and the status line and receipt header, and the request with that header remains on the witness host; the execution protocol does not disclose the response body to the Verifier or the front",
      "that the response stayed private from SubEtha after the call: this requester supplies response data to the worker, and SubEtha learns it if it operates that worker or the Provider",
      "that SubEtha learned nothing else about the call: it knows the payer, the amounts, the API, the sizes, the timing and the network address this requester connected from",
      "anything to a party who does not trust SubEtha as the witness and, in proxy mode, its provider-facing network path: the verification is a statement to a requester who trusts SubEtha, not a portable or trustless proof",
      "that the worker is run independently of SubEtha, which runs the witness (gateway, Verifier front, Router and Verifier)",
    ]);
    expect(REQUESTER_EXECUTOR_NON_CLAIMS[3]).toBe(WITNESS_NON_CLAIMS[2]);
    expect(Object.isFrozen(REQUESTER_EXECUTOR_NON_CLAIMS)).toBe(true);
    expect(REQUESTER_EXECUTOR_CALL_NON_CLAIMS).toEqual([...NON_CLAIMS, ...REQUESTER_EXECUTOR_NON_CLAIMS]);
  });

  it("callNonClaims: today's lists for local and witness, the mode's five lines for the third transport", () => {
    expect(callNonClaims("local")).toBe(NON_CLAIMS);
    expect(callNonClaims("witness")).toBe(WITNESS_CALL_NON_CLAIMS);
    expect(callNonClaims("requester-executor")).toBe(REQUESTER_EXECUTOR_CALL_NON_CLAIMS);
    // The executor line of the witness mode never appears in a requester-executor list, nor the reverse.
    expect(callNonClaims("requester-executor")).not.toContain(WITNESS_NON_CLAIMS[0]);
    expect(callNonClaims("requester-executor")).not.toContain(WITNESS_NON_CLAIMS[3]);
    expect(callNonClaims("witness")).not.toContain(REQUESTER_EXECUTOR_NON_CLAIMS[0]);
  });

  it("taskNonClaims takes the mode; existing outputs are unchanged", () => {
    expect(taskNonClaims()).toBe(TASK_NON_CLAIMS);
    expect(taskNonClaims({ ensWorker: false })).toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS]);
    expect(taskNonClaims({ ensWorker: true })).toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS, ENS_SIGNATURE_NON_CLAIM]);
    expect(taskNonClaims({ ensWorker: true, mode: "witness-executor" })).toEqual(taskNonClaims({ ensWorker: true }));
    expect(taskNonClaims({ ensWorker: true, commonOperator: true })).toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS, ENS_SIGNATURE_NON_CLAIM, COMMON_OPERATOR_NON_CLAIM]);
    expect(taskNonClaims({ ensWorker: false, mode: "requester-executor" })).toEqual([...TASK_NON_CLAIMS, ...REQUESTER_EXECUTOR_NON_CLAIMS]);
    expect(taskNonClaims({ ensWorker: true, mode: "requester-executor" })).toEqual([...TASK_NON_CLAIMS, ...REQUESTER_EXECUTOR_NON_CLAIMS, ENS_SIGNATURE_NON_CLAIM]);
    expect(taskNonClaims({ ensWorker: true, mode: "requester-executor" })).not.toContain(WITNESS_NON_CLAIMS[0]);
  });
});

describe("non-claims of a zUSDC payment (design 14.6, 14.9)", () => {
  it("are the frozen lines, with the verified form of the second", () => {
    expect(ZUSDC_NON_CLAIMS).toEqual([
      "that the payment was anonymous or untraceable: the payer address, the recipient address, the amount, the token, the transaction and the time are public on chain, the Coordinator sees the authorization and the order, and the Router knows the destination and the price",
      "that the receiving address was prepared by the Coordinator: the requester took it from the witness Router's quote and could not check it",
    ]);
    expect(ZUSDC_VERIFIED_RECIPIENT_NON_CLAIM).toBe(
      "that the receiving address was proven to be the Provider's: SubEtha's Coordinator stated that it is an open order of the witness Router's Provider registration recorded at setup, and the requester could not verify that cryptographically",
    );
    expect(ZUSDC_VERIFIED_NON_CLAIMS).toEqual([ZUSDC_NON_CLAIMS[0], ZUSDC_VERIFIED_RECIPIENT_NON_CLAIM]);
    expect(Object.isFrozen(ZUSDC_NON_CLAIMS) && Object.isFrozen(ZUSDC_VERIFIED_NON_CLAIMS)).toBe(true);
  });

  it("callNonClaims appends them for zUSDC only, the second chosen by the recipient check", () => {
    const bases = { local: NON_CLAIMS, witness: WITNESS_CALL_NON_CLAIMS, "requester-executor": REQUESTER_EXECUTOR_CALL_NON_CLAIMS } as const;
    for (const transport of ["local", "witness", "requester-executor"] as const) {
      const base = bases[transport];
      // USDC, or no payment record: the very same list as before (existing verdicts stay byte-identical).
      expect(callNonClaims(transport, undefined)).toBe(base);
      for (const recipientCheck of ["coordinator_verified", "not_configured", "refused", "unavailable"] as const) {
        expect(callNonClaims(transport, { asset: "usdc", recipientCheck })).toBe(base);
      }
      for (const recipientCheck of ["not_configured", "refused", "unavailable"] as const) {
        expect(callNonClaims(transport, { asset: "zusdc", recipientCheck }), recipientCheck).toEqual([...base, ...ZUSDC_NON_CLAIMS]);
      }
      const verified = callNonClaims(transport, { asset: "zusdc", recipientCheck: "coordinator_verified" });
      expect(verified).toEqual([...base, ZUSDC_NON_CLAIMS[0], ZUSDC_VERIFIED_RECIPIENT_NON_CLAIM]);
      expect(verified).not.toContain(ZUSDC_NON_CLAIMS[1]);
      expect(Object.isFrozen(verified)).toBe(true);
    }
    // A full record is accepted where the two members are asked for.
    const record: InboundRecord = { asset: "zusdc", recipient: RECIPIENT, recipientCheck: "not_configured" };
    expect(callNonClaims("requester-executor", record)).toEqual([...REQUESTER_EXECUTOR_CALL_NON_CLAIMS, ...ZUSDC_NON_CLAIMS]);
  });

  it("taskNonClaims appends the two lines for a zUSDC task, after everything it said before", () => {
    for (const mode of [undefined, "witness-executor", "requester-executor"] as const) {
      for (const ensWorker of [false, true]) {
        for (const commonOperator of [undefined, true] as const) {
          const input = { ensWorker, ...(commonOperator === undefined ? {} : { commonOperator }), ...(mode === undefined ? {} : { mode }) };
          const before = taskNonClaims(input);
          expect(taskNonClaims({ ...input, inboundAsset: "usdc" })).toEqual(before);
          expect(taskNonClaims({ ...input, inboundAsset: "zusdc" })).toEqual([...before, ...ZUSDC_NON_CLAIMS]);
        }
      }
    }
    expect(taskNonClaims()).not.toContain(ZUSDC_NON_CLAIMS[0]);
  });

  it("no non-claim line uses a forbidden phrase as a claim", () => {
    const lines = [...REQUESTER_EXECUTOR_NON_CLAIMS, ...ZUSDC_NON_CLAIMS, ZUSDC_VERIFIED_RECIPIENT_NON_CLAIM];
    for (const line of lines) {
      expect(line.startsWith("that ") || line.startsWith("anything ")).toBe(true);
      expect(line).not.toMatch(/private payment/i);
      expect(line).not.toMatch(/\bUSDC\b/);
    }
    // "anonymous" and "untraceable" occur only as what is NOT claimed.
    expect(lines.filter((line) => /anonymous|untraceable/.test(line))).toEqual([ZUSDC_NON_CLAIMS[0]]);
    expect(ZUSDC_NON_CLAIMS[0]!.startsWith("that the payment was anonymous or untraceable: ")).toBe(true);
  });
});

describe("inbound record", () => {
  it("parses exactly the three keys with their values", () => {
    for (const asset of ["usdc", "zusdc"] as const) {
      for (const recipientCheck of ["coordinator_verified", "not_configured", "refused", "unavailable"] as const) {
        const record = { asset, recipient: RECIPIENT, recipientCheck };
        expect(parseInboundRecord(JSON.parse(JSON.stringify(record)))).toEqual(record);
      }
    }
    // The recipient is kept as recorded.
    expect(parseInboundRecord({ asset: "zusdc", recipient: RECIPIENT.toLowerCase(), recipientCheck: "refused" })?.recipient).toBe(RECIPIENT.toLowerCase());
    const good = { asset: "zusdc", recipient: RECIPIENT, recipientCheck: "not_configured" };
    const bad: unknown[] = [
      undefined,
      null,
      "zusdc",
      1,
      [],
      [good],
      {},
      { ...good, asset: "ZUSDC" },
      { ...good, asset: ZUSDC },
      { ...good, asset: "dai" },
      { ...good, recipient: "0x1234" },
      { ...good, recipient: RECIPIENT.slice(2) },
      { ...good, recipient: `${RECIPIENT}00` },
      { ...good, recipient: 1 },
      { ...good, recipientCheck: "verified" },
      { ...good, recipientCheck: true },
      { ...good, kind: "zusdc" },
      { ...good, assetAddress: ZUSDC },
      { asset: "zusdc", recipient: RECIPIENT },
      { asset: "zusdc", recipientCheck: "refused" },
      { recipient: RECIPIENT, recipientCheck: "refused" },
      JSON.parse(`{"asset":"zusdc","recipient":"${RECIPIENT}","recipientCheck":"refused","__proto__":{}}`),
      JSON.parse(`{"asset":"zusdc","recipient":"${RECIPIENT}","__proto__":"refused"}`),
      new Map(Object.entries(good)),
    ];
    for (const value of bad) expect(parseInboundRecord(value), JSON.stringify(value)).toBeUndefined();
  });

  it("a verdict carries it under inboundPayment, optionally", () => {
    const base: Verdict = {
      version: "subetha-verdict-v1",
      taskId: "t",
      callNumber: 1,
      orderId: "0".repeat(64),
      paymentId: "pay_1",
      verified: true,
      deliverable: { present: true, referencesResponse: true },
      amounts: { upstream: "1000", routerFee: "100", workerReward: "0", asset: ZUSDC, network: "eip155:84532" },
      unverifiedReason: null,
      nonClaims: callNonClaims("requester-executor"),
    };
    const paid: Verdict = { ...base, inboundPayment: { asset: "zusdc", recipient: RECIPIENT, recipientCheck: "not_configured" }, nonClaims: callNonClaims("requester-executor", { asset: "zusdc", recipientCheck: "not_configured" }) };
    expect("inboundPayment" in base).toBe(false);
    expect(parseInboundRecord(JSON.parse(JSON.stringify(paid)).inboundPayment)).toEqual(paid.inboundPayment);
    const checks: readonly RecipientCheck[] = ["coordinator_verified", "not_configured", "refused", "unavailable"];
    expect(checks).toContain(paid.inboundPayment?.recipientCheck);
  });
});

describe("inbound assets and the zUSDC pin (design 14.3, 14.4)", () => {
  it("the pin is the frozen value: discriminated by asset, with assetAddress and no payTo", () => {
    expect(ZUSDC_PIN).toEqual({ asset: "zusdc", network: "eip155:84532", assetAddress: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f", rail: "subetha-exact", domain: { name: "zERC20 USD Coin", version: "1" }, maxAmount: 20000n });
    expect(Object.keys(ZUSDC_PIN).sort()).toEqual(["asset", "assetAddress", "domain", "maxAmount", "network", "rail"]);
    expect(Object.isFrozen(ZUSDC_PIN) && Object.isFrozen(ZUSDC_PIN.domain)).toBe(true);
    expect(isChecksumAddress(ZUSDC_PIN.assetAddress)).toBe(true);
    expect(typeof ZUSDC_PIN.maxAmount).toBe("bigint");

    const pins: InboundPin[] = [ZUSDC_PIN, { asset: "usdc", network: "eip155:84532", assetAddress: USDC, payTo: RECIPIENT }];
    const described = pins.map((pin) => (pin.asset === "zusdc" ? `${pin.asset} ${pin.assetAddress} ${pin.rail} ${pin.domain.name} ${pin.domain.version} ${pin.maxAmount}` : `${pin.asset} ${pin.assetAddress} ${pin.payTo}`));
    expect(described).toEqual([`zusdc ${ZUSDC} subetha-exact zERC20 USD Coin 1 20000`, `usdc ${USDC} ${RECIPIENT}`]);
    expect("payTo" in ZUSDC_PIN).toBe(false);
    expect("kind" in ZUSDC_PIN).toBe(false);
  });

  it("inboundAssetOf derives the discriminator from the mandate's network and token address", () => {
    const usdc = { asset: "usdc", assetAddress: USDC, symbol: "test USDC", decimals: 6, explorerTx: "https://sepolia.basescan.org/tx/", explorerAddress: "https://sepolia.basescan.org/address/" };
    const zusdc = { asset: "zusdc", assetAddress: ZUSDC, symbol: "test zUSDC", decimals: 6, explorerTx: "https://sepolia.basescan.org/tx/", explorerAddress: "https://sepolia.basescan.org/address/" };
    expect(inboundAssetOf({ network: "eip155:84532", asset: USDC })).toEqual(usdc);
    expect(inboundAssetOf({ network: "eip155:84532", asset: ZUSDC })).toEqual(zusdc);
    // The mandate may spell the address in any hex case (the policy check compares it so); the result is EIP-55.
    expect(inboundAssetOf({ network: "eip155:84532", asset: USDC.toLowerCase() })).toEqual(usdc);
    expect(inboundAssetOf({ network: "eip155:84532", asset: `0x${ZUSDC.slice(2).toUpperCase()}` })).toEqual(zusdc);
    expect(isChecksumAddress(USDC) && isChecksumAddress(ZUSDC)).toBe(true);
    expect(inboundAssetOf({ network: "eip155:84532", asset: ZUSDC })?.assetAddress).toBe(ZUSDC_PIN.assetAddress);
    // A whole mandate inbound with further members is read by its two fields.
    expect(inboundAssetOf(JSON.parse(`{"network":"eip155:84532","asset":"${ZUSDC}"}`) as { network: string; asset: string })?.asset).toBe("zusdc");
  });

  it("unknown assets, networks and shapes give undefined", () => {
    const bad: unknown[] = [
      { network: "eip155:8453", asset: USDC },
      { network: "eip155:8453", asset: ZUSDC },
      { network: "eip155:84532 ", asset: ZUSDC },
      { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", asset: ZUSDC },
      { network: "eip155:84532", asset: RECIPIENT },
      { network: "eip155:84532", asset: `${ZUSDC}00` },
      { network: "eip155:84532", asset: ZUSDC.slice(2) },
      { network: "eip155:84532", asset: "zusdc" },
      { network: "eip155:84532", asset: "usdc" },
      { network: "eip155:84532", asset: "" },
      { network: "eip155:84532" },
      { asset: ZUSDC },
      { network: 84532, asset: ZUSDC },
      { network: "eip155:84532", asset: 1 },
      {},
      null,
      undefined,
      "zusdc",
      [],
    ];
    for (const value of bad) expect(inboundAssetOf(value as { network: string; asset: string }), JSON.stringify(value)).toBeUndefined();
  });
});

describe("zUSDC authorization lifetime (design 14.3; units of 3.7)", () => {
  // The offer as the Router's `subetha-exact` rail sends it: `extra.expiresAt` is Unix SECONDS; the signer copies it
  // unchanged into `validBefore`. The requester's clock is in MILLISECONDS.
  const OFFER = JSON.parse(
    `{"scheme":"exact","network":"eip155:84532","asset":"${ZUSDC}","payTo":"${RECIPIENT}","amount":"1100","extra":{"name":"zERC20 USD Coin","version":"1","challengeNonce":"0x${"ab".repeat(32)}","expiresAt":1796472150}}`,
  ) as { extra: { expiresAt: unknown } };
  const EXPIRES_AT = 1796472150;
  const EXPIRES_AT_MS = 1796472150000;

  it("the constants are the design's, in milliseconds", () => {
    expect(MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS).toBe(150000);
    expect(MIN_ZUSDC_AUTHORIZATION_REMAINING_MS).toBe(10000);
    expect(OFFER.extra.expiresAt).toBe(EXPIRES_AT);
  });

  it("converts seconds to milliseconds: the boundary vectors", () => {
    const at = (nowMs: number): [number | undefined, boolean] => [zusdcRemainingLifetimeMs(OFFER.extra.expiresAt, nowMs), zusdcAuthorizationLifetimeOk(OFFER.extra.expiresAt, nowMs)];
    // Remaining 150.000 s accepted; 150.001 s refused (a clock 1 ms earlier).
    expect(at(EXPIRES_AT_MS - 150_000)).toEqual([150_000, true]);
    expect(at(EXPIRES_AT_MS - 150_001)).toEqual([150_001, false]);
    // Remaining 10.000 s accepted; 9.999 s refused.
    expect(at(EXPIRES_AT_MS - 10_000)).toEqual([10_000, true]);
    expect(at(EXPIRES_AT_MS - 9_999)).toEqual([9_999, false]);
    // The Router's usual 120 s window, and the middle.
    expect(at(EXPIRES_AT_MS - 120_000)).toEqual([120_000, true]);
    expect(at(EXPIRES_AT_MS - 60_000)).toEqual([60_000, true]);
    // Expired: a number (negative or zero), never accepted.
    expect(at(EXPIRES_AT_MS)).toEqual([0, false]);
    expect(at(EXPIRES_AT_MS + 1)).toEqual([-1, false]);
    // A widened offer window (the Router's ROUTER_SUBETHA_EXACT_OFFER_SECONDS) is refused, never shortened.
    expect(at(EXPIRES_AT_MS - 300_000)).toEqual([300_000, false]);
    // The result is exactly seconds * 1000 - nowMs.
    expect(zusdcRemainingLifetimeMs(1, 0)).toBe(1000);
    expect(zusdcRemainingLifetimeMs(4_102_444_800, 0)).toBe(4_102_444_800_000);
  });

  it("refuses a value that is not a safe integer of seconds in range", () => {
    const now = EXPIRES_AT_MS - 60_000;
    const bad: [string, unknown][] = [
      ["a value in milliseconds", EXPIRES_AT_MS],
      ["a value in milliseconds, in range as a lifetime", now + 60_000],
      ["just above the year 2100", 4_102_444_801],
      ["a float", 1796472150.5],
      ["a float near the bound", EXPIRES_AT + 0.001],
      ["a string", "1796472150"],
      ["a numeric string from JSON", JSON.parse('"1796472150"')],
      ["0", 0],
      ["-0", -0],
      ["a negative", -1796472150],
      ["2^53", 2 ** 53],
      ["2^53 - 1", 2 ** 53 - 1],
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["a bigint", 1796472150n],
      ["null", null],
      ["undefined", undefined],
      ["an object", { expiresAt: EXPIRES_AT }],
      ["an array", [EXPIRES_AT]],
      ["true", true],
    ];
    for (const [name, value] of bad) {
      expect(zusdcRemainingLifetimeMs(value, now), name).toBeUndefined();
      expect(zusdcAuthorizationLifetimeOk(value, now), name).toBe(false);
    }
    // The same vectors as the Router would serialize them.
    for (const text of ["1796472150000", "1796472150.5", '"1796472150"', "0", "-0", "-1", "9007199254740992", "null", "1e400"]) {
      const offer = JSON.parse(`{"extra":{"expiresAt":${text}}}`) as { extra: { expiresAt: unknown } };
      expect(zusdcRemainingLifetimeMs(offer.extra.expiresAt, now), text).toBeUndefined();
    }
    expect(zusdcRemainingLifetimeMs((JSON.parse("{}") as { expiresAt?: unknown }).expiresAt, now)).toBeUndefined();
    // The largest value that is still seconds.
    expect(zusdcRemainingLifetimeMs(4_102_444_800, now)).toBe(4_102_444_800_000 - now);
    // The clock must be a safe integer of milliseconds too.
    for (const clock of [Number.NaN, 1.5, 2 ** 53, Number.POSITIVE_INFINITY, "1796472090000" as unknown as number]) {
      expect(zusdcRemainingLifetimeMs(EXPIRES_AT, clock), String(clock)).toBeUndefined();
      expect(zusdcAuthorizationLifetimeOk(EXPIRES_AT, clock), String(clock)).toBe(false);
    }
    // A clock given in seconds makes the offer look far too long-lived: refused, not accepted.
    expect(zusdcAuthorizationLifetimeOk(EXPIRES_AT, Math.floor(now / 1000))).toBe(false);
  });
});
