/**
 * Final-answer signatures in delegated mode (specs/delegated-d.md DH-9). The 7.2 text of witness-design is unchanged;
 * only two of its digests are taken from the delegated builders of `packages/protocol/src/delegated.ts`:
 *
 * - "claims sha256"   = `delegatedClaimsSha256` (a claim may cite a child's call through `childTaskId`)
 * - "supplied sha256" = `delegatedSuppliedSha256` (a hire seq's row carries the child-result digest)
 *
 * Both equal the witness digests when no claim cites a child and no row is a child result, so a delegated worker
 * that never hired signs exactly the bytes a plain worker signs.
 *
 * As in `sign.ts`: the signer only signs a text built here from its own values, and the verifier rebuilds the text
 * from its OWN records (the acceptance it verified, the supplied rows it holds), never from what the worker sends.
 */
import {
  delegatedClaimsSha256,
  delegatedSuppliedSha256,
  type DelegatedClaim,
  type DelegatedSuppliedEntry,
} from "../../protocol/src/delegated.js";
import { acceptanceSha256, answerSha256, answerText, isChecksumAddress, isPlainText, MAX_ANSWER_CHARS, WitnessFormatError } from "../../protocol/src/witness.js";
import { recoverTextSigner, type AnswerCheck, type IdentitySigner } from "./sign.js";

export interface DelegatedAnswerBody {
  readonly taskId: string;
  readonly answer: string;
  readonly claims: readonly DelegatedClaim[];
}

/** 7.2 text in delegated mode. Throws `WitnessFormatError` on any malformed input (fail closed). */
export function delegatedAnswerTextFor(acceptance: string, result: DelegatedAnswerBody, supplied: readonly DelegatedSuppliedEntry[]): string {
  const taskLine = acceptance.split("\n").find((line) => line.startsWith("task: "));
  if (taskLine === undefined || taskLine.slice("task: ".length) !== result.taskId) throw new WitnessFormatError("task_id_mismatch");
  if (!isPlainText(result.answer, MAX_ANSWER_CHARS)) throw new WitnessFormatError("answer_text");
  return answerText({
    acceptanceSha256: acceptanceSha256(acceptance),
    taskId: result.taskId,
    answerSha256: answerSha256(result.answer),
    claimsSha256: delegatedClaimsSha256(result.claims),
    suppliedSha256: delegatedSuppliedSha256(supplied),
  });
}

/** W's side: signs the delegated 7.2 text over its stored acceptance text, its answer and its supplied rows. */
export async function signDelegatedAnswer(signer: IdentitySigner, acceptance: string, body: DelegatedAnswerBody, supplied: readonly DelegatedSuppliedEntry[]): Promise<{ readonly text: string; readonly signature: string }> {
  const text = delegatedAnswerTextFor(acceptance, body, supplied);
  return { text, signature: await signer.signText(text) };
}

/**
 * R's side: rebuilds the delegated 7.2 text from the acceptance text R verified, the result's answer and claims and
 * the supplied rows from R's OWN records (child rows with the child-result digest R persisted), and requires the
 * resolved address as signer.
 */
export async function verifyDelegatedAnswer(acceptance: string, result: DelegatedAnswerBody & { readonly signature: unknown }, supplied: readonly DelegatedSuppliedEntry[], resolvedAddress: string): Promise<AnswerCheck> {
  let text: string;
  try {
    text = delegatedAnswerTextFor(acceptance, { taskId: result.taskId, answer: result.answer, claims: result.claims }, supplied);
  } catch (error) {
    if (error instanceof WitnessFormatError) return { valid: false, reason: "answer_text_invalid" };
    throw error;
  }
  if (!isChecksumAddress(resolvedAddress)) return { valid: false, reason: "answer_signature_invalid", text };
  const recovered = await recoverTextSigner(text, result.signature);
  if (recovered === undefined || recovered !== resolvedAddress) return { valid: false, reason: "answer_signature_invalid", text };
  return { valid: true, text };
}
