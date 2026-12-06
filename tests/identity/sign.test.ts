import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, describe, expect, it } from "vitest";

import { loadSignerFile, recoverTextSigner, recoverTextSignerSync, signAcceptance, signAnswer, signerFromPrivateKey, verifyAcceptance, verifyAnswer } from "../../packages/identity/src/sign.js";
import { acceptanceText, sha256Hex, suppliedEntryOf, type HireBinding, type SuppliedEntry, type SupplyResultInput, type TaskBody } from "../../packages/protocol/src/witness.js";

// Fresh throwaway keys only (never a real key).
const worker = signerFromPrivateKey(generatePrivateKey());
const otherKey = signerFromPrivateKey(generatePrivateKey());
const requester = privateKeyToAccount(generatePrivateKey()).address;
const NOW = 1_800_000_000_000;
const ENDPOINT = "https://worker.example.org/mcp";
const NAME = "worker.example.eth";
const own = { endpoint: ENDPOINT, ensNames: [NAME] };

const task: TaskBody = { taskId: "task-1", instruction: "Report the ETH price.", apis: [{ id: "eth-price", description: "ETH spot price" }], maxCalls: 2 };
const hire: HireBinding = {
  protocol: "subetha-hire-v1",
  ensChainId: 11155111,
  ensName: NAME,
  ensBlock: "7000000",
  endpoint: ENDPOINT,
  requester,
  taskId: "task-1",
  mandateSha256: "1".repeat(64),
  nonce: "2".repeat(32),
  expiresAtMs: NOW + 10 * 60_000,
};
const SECRET = "3".repeat(64);

/** A fresh throwaway signer whose EIP-55 spelling has an uppercase letter (so its lowercase spelling is invalid). */
function mixedCaseSigner(): ReturnType<typeof signerFromPrivateKey> {
  for (let i = 0; i < 64; i++) {
    const signer = signerFromPrivateKey(generatePrivateKey());
    if (signer.address !== signer.address.toLowerCase()) return signer;
  }
  throw new Error("no key with a mixed-case checksum address in 64 tries");
}

describe("acceptance (7.1, K-2, K-3, AT-7)", () => {
  it("W signs the protocol text; R verifies it against the resolved address", async () => {
    const signed = await signAcceptance(worker, { hire, task, taskSecret: SECRET }, own, NOW);
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;
    expect(signed.text).toBe(acceptanceText(hire, task));
    expect(signed.signer).toBe(worker.address);
    expect(await verifyAcceptance(hire, task, signed.signature, worker.address, NOW)).toEqual({ valid: true, text: signed.text });
  });

  it("W refuses to sign for another endpoint, another name, a past or too-far expiry, or a malformed input", async () => {
    const at = (h: Partial<HireBinding>) => signAcceptance(worker, { hire: { ...hire, ...h }, task, taskSecret: SECRET }, own, NOW);
    expect(await at({ endpoint: "https://evil.example.org/mcp" })).toEqual({ ok: false, reason: "endpoint_not_mine" });
    expect(await at({ ensName: "other.example.eth" })).toEqual({ ok: false, reason: "ens_name_not_mine" });
    expect(await at({ expiresAtMs: NOW })).toEqual({ ok: false, reason: "acceptance_expiry" });
    expect(await at({ expiresAtMs: NOW + 16 * 60_000 })).toEqual({ ok: false, reason: "acceptance_expiry" });
    expect(await at({ taskId: "task-2" })).toEqual({ ok: false, reason: "task_id_mismatch" });
    expect((await signAcceptance(worker, { hire, task, taskSecret: "short" }, own, NOW)).ok).toBe(false);
  });

  it("a signature by another key is refused (wrong ENS signing key)", async () => {
    const signed = await signAcceptance(otherKey, { hire, task, taskSecret: SECRET }, own, NOW);
    if (!signed.ok) throw new Error("sign");
    expect(await verifyAcceptance(hire, task, signed.signature, worker.address, NOW)).toMatchObject({ valid: false, reason: "wrong_signer" });
  });

  it("missing, malformed, high-s and expired signatures are refused", async () => {
    const signed = await signAcceptance(worker, { hire, task, taskSecret: SECRET }, own, NOW);
    if (!signed.ok) throw new Error("sign");
    expect(await verifyAcceptance(hire, task, undefined, worker.address, NOW)).toMatchObject({ valid: false, reason: "signature_malformed" });
    expect(await verifyAcceptance(hire, task, signed.signature.toUpperCase(), worker.address, NOW)).toMatchObject({ valid: false, reason: "signature_malformed" });
    // The malleable twin (n - s, flipped v) recovers the same key but is not the canonical low-s form.
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const s = BigInt(`0x${signed.signature.slice(66, 130)}`);
    const v = signed.signature.slice(130) === "1b" ? "1c" : "1b";
    const twin = `${signed.signature.slice(0, 66)}${(n - s).toString(16).padStart(64, "0")}${v}`;
    expect(await verifyAcceptance(hire, task, twin, worker.address, NOW)).toMatchObject({ valid: false, reason: "signature_malformed" });
    expect(await verifyAcceptance(hire, task, signed.signature, worker.address, hire.expiresAtMs)).toMatchObject({ valid: false, reason: "acceptance_expired" });
  });

  it("an expected address that is not in its EIP-55 spelling is refused, even for the key that signed", async () => {
    // Not `worker.address.toLowerCase()`: `worker` is random per run, and about one key in 4,000 has a checksum with no
    // uppercase letter, whose lowercase spelling IS the valid EIP-55 one. A key whose checksum spelling has an
    // uppercase letter makes the lowercase spelling invalid on every run.
    const signer = mixedCaseSigner();
    const lower = signer.address.toLowerCase();
    expect(lower).not.toBe(signer.address);
    const signed = await signAcceptance(signer, { hire, task, taskSecret: SECRET }, own, NOW);
    if (!signed.ok) throw new Error("sign");
    expect(await verifyAcceptance(hire, task, signed.signature, signer.address, NOW)).toEqual({ valid: true, text: signed.text });
    expect(await verifyAcceptance(hire, task, signed.signature, lower, NOW)).toMatchObject({ valid: false, reason: "expected_address_invalid" });
  });

  // Every line of the 7.1 text changed in turn: R's rebuilt text then differs from what W signed.
  const otherRequester = privateKeyToAccount(generatePrivateKey()).address;
  const mutations: [string, HireBinding, TaskBody][] = [
    ["ens name", { ...hire, ensName: "worker2.example.eth" }, task],
    ["ens block", { ...hire, ensBlock: "7000001" }, task],
    ["endpoint", { ...hire, endpoint: "https://worker.example.org/mcp2" }, task],
    ["requester", { ...hire, requester: otherRequester }, task],
    ["requester (sponsored)", { ...hire, requester: "sponsored:https://live.example.org" }, task],
    ["task", { ...hire, taskId: "task-9" }, { ...task, taskId: "task-9" }],
    ["mandate sha256", { ...hire, mandateSha256: "4".repeat(64) }, task],
    ["task sha256 (instruction)", hire, { ...task, instruction: "Report the BTC price." }],
    ["task sha256 (apis)", hire, { ...task, apis: [{ id: "eth-price", description: "ETH spot price (USD)" }] }],
    ["task sha256 (maxCalls)", hire, { ...task, maxCalls: 3 }],
    ["nonce", { ...hire, nonce: "5".repeat(32) }, task],
    ["expires", { ...hire, expiresAtMs: hire.expiresAtMs + 1 }, task],
  ];
  it.each(mutations)("a changed %s fails verification", async (_line, mutatedHire, mutatedTask) => {
    const signed = await signAcceptance(worker, { hire, task, taskSecret: SECRET }, own, NOW);
    if (!signed.ok) throw new Error("sign");
    expect(acceptanceText(mutatedHire, mutatedTask)).not.toBe(signed.text);
    expect(await verifyAcceptance(mutatedHire, mutatedTask, signed.signature, worker.address, NOW)).toMatchObject({ valid: false, reason: "wrong_signer" });
  });
});

describe("final answer (7.2, K-6, AT-7)", () => {
  const verifiedText = '{"price":"3120.55"}';
  const supplies: SupplyResultInput[] = [
    { taskId: "task-1", taskSecret: SECRET, seq: 1, outcome: "verified", callNumber: 1, text: verifiedText, textSha256: sha256Hex(verifiedText) },
    { taskId: "task-1", taskSecret: SECRET, seq: 2, outcome: "refused", reason: "api_not_allowed" },
  ];
  const supplied: SuppliedEntry[] = supplies.map(suppliedEntryOf);
  const body = { taskId: "task-1", answer: "ETH is 3120.55 USD.", claims: [{ text: "ETH price is 3120.55", callNumber: 1, quote: "3120.55" }] };

  async function signedAll() {
    const acceptance = await signAcceptance(worker, { hire, task, taskSecret: SECRET }, own, NOW);
    if (!acceptance.ok) throw new Error("sign");
    const answer = await signAnswer(worker, acceptance.text, body, supplied);
    return { acceptance: acceptance.text, signature: answer.signature };
  }

  it("verifies over R's own acceptance text and supplied records", async () => {
    const { acceptance, signature } = await signedAll();
    expect(await verifyAnswer(acceptance, { ...body, signature }, supplied, worker.address)).toMatchObject({ valid: true });
    expect(await verifyAnswer(acceptance, { ...body, signature }, supplied, otherKey.address)).toMatchObject({ valid: false, reason: "answer_signature_invalid" });
  });

  const changedText = '{"price":"3120.56"}';
  const answerMutations: [string, (input: { acceptance: string }) => { acceptance: string; result: typeof body; entries: SuppliedEntry[] }][] = [
    ["acceptance (another hire)", ({ acceptance }) => ({ acceptance: acceptance.replace("nonce: 2222", "nonce: 9999"), result: body, entries: supplied })],
    ["answer", ({ acceptance }) => ({ acceptance, result: { ...body, answer: "ETH is 3120.56 USD." }, entries: supplied })],
    ["claims (quote)", ({ acceptance }) => ({ acceptance, result: { ...body, claims: [{ ...body.claims[0]!, quote: "3120.5" }] }, entries: supplied })],
    ["claims (call number)", ({ acceptance }) => ({ acceptance, result: { ...body, claims: [{ ...body.claims[0]!, callNumber: 2 }] }, entries: supplied })],
    ["claims (dropped)", ({ acceptance }) => ({ acceptance, result: { ...body, claims: [] }, entries: supplied })],
    ["supplied (one stored text changed in R's record)", ({ acceptance }) => ({ acceptance, result: body, entries: [suppliedEntryOf({ ...supplies[0]!, text: changedText, textSha256: sha256Hex(changedText) }), supplied[1]!] })],
    ["supplied (outcome)", ({ acceptance }) => ({ acceptance, result: body, entries: [{ ...supplied[0]!, outcome: "not_verified" }, supplied[1]!] })],
    ["supplied (call number)", ({ acceptance }) => ({ acceptance, result: body, entries: [{ ...supplied[0]!, callNumber: 2 }, supplied[1]!] })],
    ["supplied (one entry missing)", ({ acceptance }) => ({ acceptance, result: body, entries: [supplied[0]!] })],
    ["supplied (extra entry)", ({ acceptance }) => ({ acceptance, result: body, entries: [...supplied, { seq: 3, outcome: "failed" }] })],
  ];
  it.each(answerMutations)("a changed %s fails verification", async (_line, mutate) => {
    const { acceptance, signature } = await signedAll();
    const mutated = mutate({ acceptance });
    expect(await verifyAnswer(mutated.acceptance, { ...mutated.result, signature }, mutated.entries, worker.address)).toMatchObject({ valid: false });
  });

  it("a task id that is not the acceptance's is refused before any signature check", async () => {
    const { acceptance, signature } = await signedAll();
    expect(await verifyAnswer(acceptance, { ...body, taskId: "task-2", signature }, supplied, worker.address)).toEqual({ valid: false, reason: "answer_text_invalid" });
  });

  it("domain separation: an acceptance signature is not an answer signature and vice versa", async () => {
    const acceptance = await signAcceptance(worker, { hire, task, taskSecret: SECRET }, own, NOW);
    if (!acceptance.ok) throw new Error("sign");
    const answer = await signAnswer(worker, acceptance.text, body, supplied);
    expect(await verifyAnswer(acceptance.text, { ...body, signature: acceptance.signature }, supplied, worker.address)).toMatchObject({ valid: false });
    expect(await verifyAcceptance(hire, task, answer.signature, worker.address, NOW)).toMatchObject({ valid: false, reason: "wrong_signer" });
    expect(await recoverTextSigner(acceptance.text, acceptance.signature)).toBe(worker.address);
  });
});

describe("recoverTextSignerSync", () => {
  it("agrees with recoverTextSigner on signed, edited and malformed input", async () => {
    for (let round = 0; round < 8; round += 1) {
      const signer = signerFromPrivateKey(generatePrivateKey());
      const text = `line one ${round}\nline two`;
      const signature = await signer.signText(text);
      expect(recoverTextSignerSync(text, signature)).toBe(signer.address);
      expect(recoverTextSignerSync(text, signature)).toBe(await recoverTextSigner(text, signature));
      expect(recoverTextSignerSync(text + "x", signature)).toBe(await recoverTextSigner(text + "x", signature));
      expect(recoverTextSignerSync(text + "x", signature)).not.toBe(signer.address);
      for (const bad of [undefined, "", "0x", signature.slice(0, -2), signature.slice(0, -2) + "02", "0x" + "00".repeat(65)]) {
        expect(recoverTextSignerSync(text, bad)).toBe(await recoverTextSigner(text, bad));
        expect(recoverTextSignerSync(text, bad)).toBeUndefined();
      }
    }
  });
});

describe("identity key file", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "poc-signer-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const key = generatePrivateKey();
  const address = privateKeyToAccount(key).address;

  it("loads a 0600 file (array or object form) and checks the stated and expected address", () => {
    const file = path.join(dir, "a.json");
    writeFileSync(file, JSON.stringify([{ address, private_key: key }]), { mode: 0o600 });
    expect(loadSignerFile(file).address).toBe(address);
    expect(loadSignerFile(file, { expectedAddress: address.toLowerCase() }).address).toBe(address);
    expect(() => loadSignerFile(file, { expectedAddress: worker.address })).toThrow("identity_key_not_expected_address");
    const object = path.join(dir, "b.json");
    writeFileSync(object, JSON.stringify({ privateKey: key.slice(2) }), { mode: 0o600 });
    expect(loadSignerFile(object).address).toBe(address);
  });

  it("refuses a readable-by-others file, a wrong stated address and a malformed key, without echoing the key", () => {
    const open = path.join(dir, "open.json");
    writeFileSync(open, JSON.stringify([{ private_key: key }]), { mode: 0o600 });
    chmodSync(open, 0o644);
    expect(() => loadSignerFile(open)).toThrow("identity_key_file_mode_must_be_0600");
    const mismatch = path.join(dir, "mismatch.json");
    writeFileSync(mismatch, JSON.stringify([{ address: worker.address, private_key: key }]), { mode: 0o600 });
    expect(() => loadSignerFile(mismatch)).toThrow("identity_key_file_address_mismatch");
    const bad = path.join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify([{ private_key: "0x1234" }]), { mode: 0o600 });
    try {
      loadSignerFile(bad);
      throw new Error("expected a refusal");
    } catch (error) {
      expect((error as Error).message).toBe("identity_key_malformed");
    }
    try {
      loadSignerFile(mismatch, { expectedAddress: worker.address });
    } catch (error) {
      expect((error as Error).message).not.toContain(key.slice(2, 20));
    }
  });
});
