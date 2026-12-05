/**
 * Acceptance (7.1) and final-answer (7.2) signatures of the hiring protocol (specs/witness-design.md section 7,
 * requirements K-2, K-3, K-6, AT-7). EIP-191 `personal_sign` with viem over texts built ONLY by the protocol builders
 * of `packages/protocol/src/witness.ts`: the signer never signs a text handed to it, and the verifier always rebuilds
 * the text from its own values (a `signer` field sent by the other side is never trusted).
 *
 * The identity key is read from a file given by configuration (0600, never logged, never returned).
 */
import { readFileSync, statSync } from "node:fs";

import { secp256k1 } from "@noble/curves/secp256k1";
import { getAddress, hashMessage, hexToBytes, recoverMessageAddress, type Hex } from "viem";
import { privateKeyToAccount, publicKeyToAddress } from "viem/accounts";

import {
  acceptanceSignable,
  acceptanceText,
  answerTextFor,
  isChecksumAddress,
  isSignatureHex,
  MAX_ACCEPTANCE_AHEAD_MS,
  WitnessFormatError,
  type AcceptTaskInput,
  type HireBinding,
  type SuppliedEntry,
  type TaskBody,
} from "../../protocol/src/witness.js";
import type { AnswerClaim } from "../../protocol/src/types.js";

/** Signs EIP-191 text. The key stays inside; only the address is visible. */
export interface IdentitySigner {
  readonly address: string;
  signText(text: string): Promise<string>;
}

/** A signer from a 32-byte private key in hex (with or without `0x`). The key text is never returned or logged. */
export function signerFromPrivateKey(keyText: string): IdentitySigner {
  const trimmed = keyText.trim();
  const hex = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Error("identity_key_malformed");
  let account: ReturnType<typeof privateKeyToAccount>;
  try {
    account = privateKeyToAccount(hex.toLowerCase() as Hex);
  } catch {
    throw new Error("identity_key_malformed");
  }
  return {
    address: getAddress(account.address),
    async signText(text) {
      const signature = (await account.signMessage({ message: text })).toLowerCase();
      // viem signs low-s with v 27/28; anything else would not pass the protocol's strict shape.
      if (!isSignatureHex(signature)) throw new Error("identity_signature_shape");
      return signature;
    },
  };
}

/**
 * Loads the identity key from `file`: mode 0600 or stricter (no group or other bits), JSON object or a one-element
 * array of objects with `private_key` (or `privateKey`) and, optionally, `address`, which must then match the key.
 * Error messages are fixed words; neither the key nor the file's content appears in them.
 */
export function loadSignerFile(file: string, options: { readonly expectedAddress?: string } = {}): IdentitySigner {
  const stat = statSync(file);
  if (!stat.isFile()) throw new Error("identity_key_file_not_a_file");
  if ((stat.mode & 0o077) !== 0) throw new Error("identity_key_file_mode_must_be_0600");
  if (stat.size > 4096) throw new Error("identity_key_file_too_large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("identity_key_file_unreadable");
  }
  const entry = Array.isArray(parsed) ? (parsed.length === 1 ? parsed[0] : undefined) : parsed;
  if (typeof entry !== "object" || entry === null) throw new Error("identity_key_file_shape");
  const record = entry as Record<string, unknown>;
  const key = record["private_key"] ?? record["privateKey"];
  if (typeof key !== "string") throw new Error("identity_key_file_shape");
  const signer = signerFromPrivateKey(key);
  const stated = record["address"];
  if (stated !== undefined && (typeof stated !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(stated) || getAddress(stated as Hex) !== signer.address)) throw new Error("identity_key_file_address_mismatch");
  if (options.expectedAddress !== undefined && getAddress(options.expectedAddress as Hex) !== signer.address) throw new Error("identity_key_not_expected_address");
  return signer;
}

/** The EIP-55 address that signed `text`, or `undefined` for a malformed or unrecoverable signature. */
export async function recoverTextSigner(text: string, signature: unknown): Promise<string | undefined> {
  if (!isSignatureHex(signature)) return undefined;
  try {
    return getAddress(await recoverMessageAddress({ message: text, signature: signature as Hex }));
  } catch {
    return undefined;
  }
}

/**
 * `recoverTextSigner` without a promise, for code that builds a view synchronously. Same rule: the EIP-55 address
 * that signed `text` (EIP-191 personal_sign), or `undefined` for a malformed or unrecoverable signature.
 */
export function recoverTextSignerSync(text: string, signature: unknown): string | undefined {
  if (!isSignatureHex(signature)) return undefined;
  try {
    const bytes = hexToBytes(signature as Hex);
    const v = bytes[64]!;
    const recovery = v === 27 || v === 28 ? v - 27 : v;
    if (recovery !== 0 && recovery !== 1) return undefined;
    const point = secp256k1.Signature.fromCompact(bytes.slice(0, 64)).addRecoveryBit(recovery).recoverPublicKey(hexToBytes(hashMessage(text)));
    return getAddress(publicKeyToAddress(`0x${point.toHex(false)}`));
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 7.1 acceptance
// ---------------------------------------------------------------------------------------------------------------

export type AcceptanceSigned = { readonly ok: true; readonly input: AcceptTaskInput; readonly text: string; readonly signer: string; readonly signature: string } | { readonly ok: false; readonly reason: string };

/**
 * W's side: signs only when the protocol's sign conditions hold (own endpoint, own name, task ids agree, expiry in
 * the future and at most 15 minutes ahead). The text is the protocol builder's output for the parsed input.
 */
export async function signAcceptance(signer: IdentitySigner, input: unknown, own: { readonly endpoint: string; readonly ensNames: readonly string[] }, nowMs: number): Promise<AcceptanceSigned> {
  const signable = acceptanceSignable(input, own, nowMs);
  if (!signable.ok) return signable;
  return { ok: true, input: signable.value.input, text: signable.value.text, signer: signer.address, signature: await signer.signText(signable.value.text) };
}

export type AcceptanceCheck = { readonly valid: true; readonly text: string } | { readonly valid: false; readonly reason: "acceptance_text_invalid" | "signature_malformed" | "wrong_signer" | "acceptance_expired" | "expected_address_invalid"; readonly text?: string };

/**
 * R's side (K-3): rebuilds the 7.1 text from R's OWN hire binding and task, and requires that the signature
 * recovers to the address resolved from ENS and that the acceptance has not expired. Any failure ends the hire
 * `worker_not_authenticated` before any quote.
 */
export async function verifyAcceptance(hire: HireBinding, task: TaskBody, signature: unknown, resolvedAddress: string, nowMs: number): Promise<AcceptanceCheck> {
  if (!isChecksumAddress(resolvedAddress)) return { valid: false, reason: "expected_address_invalid" };
  let text: string;
  try {
    text = acceptanceText(hire, task);
  } catch (error) {
    if (error instanceof WitnessFormatError) return { valid: false, reason: "acceptance_text_invalid" };
    throw error;
  }
  if (!(hire.expiresAtMs > nowMs) || hire.expiresAtMs - nowMs > MAX_ACCEPTANCE_AHEAD_MS) return { valid: false, reason: "acceptance_expired", text };
  if (!isSignatureHex(signature)) return { valid: false, reason: "signature_malformed", text };
  const recovered = await recoverTextSigner(text, signature);
  if (recovered === undefined) return { valid: false, reason: "signature_malformed", text };
  if (recovered !== resolvedAddress) return { valid: false, reason: "wrong_signer", text };
  return { valid: true, text };
}

// ---------------------------------------------------------------------------------------------------------------
// 7.2 final answer
// ---------------------------------------------------------------------------------------------------------------

export interface AnswerBody {
  readonly taskId: string;
  readonly answer: string;
  readonly claims: readonly AnswerClaim[];
}

/** W's side: signs the 7.2 text over its stored acceptance text, its answer and the supplied transcript it holds. */
export async function signAnswer(signer: IdentitySigner, acceptance: string, body: AnswerBody, supplied: readonly SuppliedEntry[]): Promise<{ readonly text: string; readonly signature: string }> {
  const text = answerTextFor(acceptance, body, supplied);
  return { text, signature: await signer.signText(text) };
}

export type AnswerCheck = { readonly valid: true; readonly text: string } | { readonly valid: false; readonly reason: "answer_text_invalid" | "answer_signature_invalid"; readonly text?: string };

/**
 * R's side (K-6): rebuilds the 7.2 text from the acceptance text R verified, the result's answer and claims, and the
 * supplied entries from R's OWN hire record (never from W), and requires the resolved address as signer. A mismatch
 * in any digest (answer, claims, supplied transcript) gives `answer_signature_invalid`.
 */
export async function verifyAnswer(acceptance: string, result: AnswerBody & { readonly signature: unknown }, supplied: readonly SuppliedEntry[], resolvedAddress: string): Promise<AnswerCheck> {
  let text: string;
  try {
    text = answerTextFor(acceptance, { taskId: result.taskId, answer: result.answer, claims: result.claims }, supplied);
  } catch (error) {
    if (error instanceof WitnessFormatError) return { valid: false, reason: "answer_text_invalid" };
    throw error;
  }
  if (!isChecksumAddress(resolvedAddress)) return { valid: false, reason: "answer_signature_invalid", text };
  const recovered = await recoverTextSigner(text, result.signature);
  if (recovered === undefined || recovered !== resolvedAddress) return { valid: false, reason: "answer_signature_invalid", text };
  return { valid: true, text };
}
