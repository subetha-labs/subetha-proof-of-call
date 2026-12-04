/**
 * The live page's logic (site/src/lookup.ts) and the record-setting helper's plan, without a browser or a network.
 */
import { describe, expect, it } from "vitest";
import { decodeFunctionData, parseAbi, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { packetToBytes } from "viem/ens";

import type { EnsClient } from "../packages/identity/src/ens.js";
import { signWorkerResult, workerSignerFromKey } from "../packages/identity/src/sign.js";
import { PUBLIC_INDEX_VERSION, PUBLIC_RECORD_VERSION, type PublicRecord, type WorkerResultClaim } from "../packages/protocol/src/index.js";
import { lookup } from "../site/src/lookup.js";
import { planRecordCalls } from "../tools/ens-set-records.js";

const NAME = "worker.proofofcall.eth";
const ENDPOINT = "https://agents.example.org/worker";
const INDEX_URL = "https://agents.example.org/worker/proof-of-call/index.json";
const key = generatePrivateKey();
const account = privateKeyToAccount(key);
const signer = workerSignerFromKey(key)!;
const stranger = workerSignerFromKey(generatePrivateKey())!;

const ens = (overrides: Partial<{ address: string | null; context: string | null; web: string | null }> = {}): EnsClient => ({
  getBlockNumber: async () => 42n,
  getEnsAddress: async () => (overrides.address === undefined ? account.address : overrides.address),
  getEnsText: async (_name, textKey) => (textKey === "agent-context" ? (overrides.context === undefined ? "An agent." : overrides.context) : textKey === "agent-endpoint[web]" ? (overrides.web === undefined ? ENDPOINT : overrides.web) : null),
});

async function record(callNumber: number, by = signer, ensName = NAME): Promise<PublicRecord> {
  const claim: WorkerResultClaim = { taskId: "task-1", callNumber, bundleSha256: "ab".repeat(32), deliverableSha256: "cd".repeat(32), responseSha256: "ef".repeat(32) };
  return {
    version: PUBLIC_RECORD_VERSION,
    worker: { ensName, chainId: 11155111 },
    api: "GET https://api.example.com/v1/price",
    claim,
    deliverableText: "price = 1",
    workerSignature: (await signWorkerResult(by, claim))!,
    verdict: { verified: true, unverifiedReason: null, paymentId: "pay-1", network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", upstream: "1000", routerFee: "1000", checks: { status200: true } },
  };
}

function server(files: Record<string, unknown>): { fetchJson: (url: string) => Promise<unknown>; seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    fetchJson: async (url) => {
      seen.push(url);
      if (!(url in files)) throw new Error("404");
      return files[url];
    },
  };
}
const index = (records: string[], ensName = NAME): unknown => ({ version: PUBLIC_INDEX_VERSION, ensName, records });

describe("live page lookup", () => {
  it("resolves the name, reads the index from the endpoint in the name's record, and accepts records the name signed", async () => {
    const net = server({ [INDEX_URL]: index(["task-1/call-1.json"]), "https://agents.example.org/worker/proof-of-call/task-1/call-1.json": await record(1) });
    const result = await lookup({ ens: ens(), fetchJson: net.fetchJson }, "Worker.ProofOfCall.eth", 11155111);
    expect(result).toMatchObject({ state: "records", worker: { ensName: NAME, address: account.address }, indexUrl: INDEX_URL });
    expect(result.state === "records" && result.records.map((item) => item.check.state)).toEqual(["signed_by_name"]);
    // Only the endpoint named in the ENS record is contacted.
    expect(net.seen).toEqual([INDEX_URL, "https://agents.example.org/worker/proof-of-call/task-1/call-1.json"]);
  });

  it("marks a record another key signed, a record for another name, a malformed one and an unreachable one", async () => {
    const base = "https://agents.example.org/worker/proof-of-call/";
    const net = server({
      [INDEX_URL]: index(["task-1/call-1.json", "task-1/call-2.json", "task-1/call-3.json", "task-1/call-4.json"]),
      [`${base}task-1/call-1.json`]: await record(1, stranger),
      [`${base}task-1/call-2.json`]: await record(2, signer, "other.eth"),
      [`${base}task-1/call-3.json`]: { hello: "world" },
    });
    const result = await lookup({ ens: ens(), fetchJson: net.fetchJson }, NAME, 11155111);
    expect(result.state === "records" && result.records.map((item) => item.check.state)).toEqual(["signature_mismatch", "other_name", "malformed", "unreachable"]);
  });

  it("a record signed for call 1 does not pass as call 2", async () => {
    const one = await record(1);
    const net = server({ [INDEX_URL]: index(["task-1/call-2.json"]), "https://agents.example.org/worker/proof-of-call/task-1/call-2.json": { ...one, claim: { ...one.claim, callNumber: 2 } } });
    const result = await lookup({ ens: ens(), fetchJson: net.fetchJson }, NAME, 11155111);
    expect(result.state === "records" && result.records[0]?.check.state).toBe("signature_mismatch");
  });

  it.each([
    [{ address: null }, "ens_name_not_found"],
    [{ context: null }, "ens_no_agent_context"],
    [{ web: "http://plain.example/" }, "ens_no_web_endpoint"],
  ])("stops at ENS for %j and fetches nothing", async (overrides, reason) => {
    const net = server({});
    expect(await lookup({ ens: ens(overrides), fetchJson: net.fetchJson }, NAME, 11155111)).toMatchObject({ state: "refused", reason });
    expect(net.seen).toEqual([]);
  });

  it("reports no records for a missing, malformed, foreign or empty index", async () => {
    expect(await lookup({ ens: ens(), fetchJson: server({}).fetchJson }, NAME, 11155111)).toMatchObject({ state: "no_records", why: "index_unreachable" });
    expect(await lookup({ ens: ens(), fetchJson: server({ [INDEX_URL]: { records: "x" } }).fetchJson }, NAME, 11155111)).toMatchObject({ state: "no_records", why: "index_malformed" });
    expect(await lookup({ ens: ens(), fetchJson: server({ [INDEX_URL]: index(["task-1/call-1.json"], "other.eth") }).fetchJson }, NAME, 11155111)).toMatchObject({ state: "no_records", why: "index_for_another_name" });
    expect(await lookup({ ens: ens(), fetchJson: server({ [INDEX_URL]: index([]) }).fetchJson }, NAME, 11155111)).toMatchObject({ state: "no_records", why: "index_empty" });
  });

  it("an index cannot point outside its own directory", async () => {
    const net = server({ [INDEX_URL]: index(["https://evil.example/task-1/call-1.json"]) });
    expect(await lookup({ ens: ens(), fetchJson: net.fetchJson }, NAME, 11155111)).toMatchObject({ state: "no_records", why: "index_malformed" });
    expect(net.seen).toEqual([INDEX_URL]);
  });
});

describe("record-setting helper", () => {
  const abi = parseAbi(["function setAddress(bytes name, uint256 coinType, bytes addressBytes)", "function setText(bytes name, string key, string value)"]);

  it("plans the address record and the ENSIP-26 text records with the ENSv2 setters", () => {
    const calls = planRecordCalls({ name: "Worker.ProofOfCall.eth", address: account.address, context: "An agent.", web: "https://agents.example.org/worker/", a2a: "https://agents.example.org/a2a" });
    if ("error" in calls) throw new Error(calls.error);
    const decoded = calls.map((call) => decodeFunctionData({ abi, data: call.data }));
    const dnsName = toHex(packetToBytes(NAME));
    expect(decoded.map((call) => call.functionName)).toEqual(["setAddress", "setText", "setText", "setText"]);
    expect(decoded[0]?.args).toEqual([dnsName, 60n, account.address.toLowerCase()]);
    expect(decoded.slice(1).map((call) => call.args)).toEqual([
      [dnsName, "agent-context", "An agent."],
      [dnsName, "agent-endpoint[web]", "https://agents.example.org/worker/"],
      [dnsName, "agent-endpoint[a2a]", "https://agents.example.org/a2a"],
    ]);
  });

  it("refuses bad input before anything is encoded", () => {
    expect(planRecordCalls({ name: "nodots", address: account.address, context: "x", web: "https://a.example/" })).toEqual({ error: "name is not a valid ENS name" });
    expect(planRecordCalls({ name: NAME, address: "0x12", context: "x", web: "https://a.example/" })).toEqual({ error: "address is not a valid address" });
    expect(planRecordCalls({ name: NAME, address: account.address, context: " ", web: "https://a.example/" })).toMatchObject({ error: expect.stringContaining("context") });
    expect(planRecordCalls({ name: NAME, address: account.address, context: "x", web: "http://a.example/" })).toMatchObject({ error: expect.stringContaining("--web") });
  });
});
