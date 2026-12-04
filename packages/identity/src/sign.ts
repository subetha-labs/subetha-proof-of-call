/**
 * Signing and checking a worker's result (specs/ens-identity.md section 3.2). EIP-191 `personal_sign` over the text
 * built by `workerResultMessage`. Shared by the worker (sign), the requester (check) and the browser page (check).
 */
import { getAddress, isAddressEqual, recoverMessageAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { isWorkerSignature, parsePublicRecord, WORKER_SIGNATURE_SCHEME, workerResultMessage, type PublicRecord, type WorkerResultClaim } from "../../protocol/src/identity.js";

export interface WorkerSigner {
  readonly address: string;
  sign(message: string): Promise<string>;
}

/** A signer from a 32-byte private key in hex (with or without `0x`). The key text is never returned or logged. */
export function workerSignerFromKey(keyText: string): WorkerSigner | undefined {
  const trimmed = keyText.trim();
  const hex = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) return undefined;
  try {
    const account = privateKeyToAccount(hex as Hex);
    return { address: account.address, sign: (message) => account.signMessage({ message }) };
  } catch {
    return undefined;
  }
}

/** Signs a claim. Undefined when the claim is not in its form (nothing is signed then). */
export async function signWorkerResult(signer: WorkerSigner, claim: WorkerResultClaim): Promise<{ scheme: typeof WORKER_SIGNATURE_SCHEME; signer: string; signature: string } | undefined> {
  const message = workerResultMessage(claim);
  if (message === undefined) return undefined;
  return { scheme: WORKER_SIGNATURE_SCHEME, signer: signer.address, signature: await signer.sign(message) };
}

export type SignatureCheck = { readonly present: false } | { readonly present: true; readonly wellFormed: false } | { readonly present: true; readonly wellFormed: true; readonly signer: string; readonly matches: boolean };

/**
 * Recovers who signed `claim` and compares with `expectedAddress`. The `signer` field inside `identity` is ignored:
 * only the recovered address counts.
 */
export async function checkWorkerSignature(identity: unknown, claim: WorkerResultClaim, expectedAddress: string): Promise<SignatureCheck> {
  if (identity === undefined) return { present: false };
  const message = workerResultMessage(claim);
  if (!isWorkerSignature(identity) || message === undefined) return { present: true, wellFormed: false };
  try {
    const signer = await recoverMessageAddress({ message, signature: identity.signature as Hex });
    return { present: true, wellFormed: true, signer: getAddress(signer), matches: isAddressEqual(signer, expectedAddress as Hex) };
  } catch {
    return { present: true, wellFormed: false };
  }
}

export type RecordCheck =
  | { readonly state: "malformed" }
  | { readonly state: "other_name"; readonly record: PublicRecord }
  | { readonly state: "signature_mismatch"; readonly record: PublicRecord; readonly signer?: string }
  | { readonly state: "signed_by_name"; readonly record: PublicRecord; readonly signer: string };

/**
 * Checks one published record (untrusted JSON) against a name and the address that name resolved to. Used by the
 * live page. `signed_by_name` means: the record names this ENS name, and the key of the resolved address signed the
 * claim in it. It says nothing about the `verdict` part, which is the requester's unsigned statement.
 */
export async function checkPublicRecord(value: unknown, ensName: string, resolvedAddress: string): Promise<RecordCheck> {
  const record = parsePublicRecord(value);
  if (record === undefined) return { state: "malformed" };
  if (record.worker.ensName !== ensName) return { state: "other_name", record };
  const check = await checkWorkerSignature(record.workerSignature, record.claim, resolvedAddress);
  if (!check.present || !check.wellFormed) return { state: "signature_mismatch", record };
  if (!check.matches) return { state: "signature_mismatch", record, signer: check.signer };
  return { state: "signed_by_name", record, signer: check.signer };
}
