/**
 * The body-privacy state of the release and the texts that follow it (worker-executor requirements WM-7, WD-7; design
 * 11). A LEAF module: it imports nothing, so every protocol module can load it at any point of its own initialization
 * without forming a cycle. Do not add an import here.
 *
 * Why a leaf: `types.ts` builds `WITNESS_NON_CLAIMS` from the state, and `types.ts` must never load
 * `execution-grant.ts` (that import made a module-initialization cycle that stopped real processes: witness → validate
 * → types → execution-grant → verifier-session, "Cannot access 'HEADER_PRINCIPAL' before initialization"). Both
 * modules load the state and the sentences from here instead.
 *
 * `execution-grant.ts` re-exports `BodyPrivacyState` and `BODY_PRIVACY_STATE` (the same binding) and defines
 * `bodyPrivacySentence` over `BODY_PRIVACY_SENTENCES`: that function throws `WitnessFormatError` for an unknown state,
 * and `WitnessFormatError` lives in `witness.ts`, which this module cannot import (witness → validate → types → here
 * would be a cycle). This module is not exported by the package barrel; its other names are internal to the package.
 */

export type BodyPrivacyState = "demonstrated" | "inconclusive" | "contrary";
/** WM-7's state: a constant of the release, changed only with the recorded evidence of WX-4 (task WB). */
export const BODY_PRIVACY_STATE: BodyPrivacyState = "inconclusive";

/** `{BODY}`: the one sentence of each state. The texts of the three states exist only here. */
export const BODY_PRIVACY_SENTENCES: Readonly<Record<BodyPrivacyState, string>> = Object.freeze({
  demonstrated: "The execution protocol does not disclose the response body to SubEtha's Verifier or front.",
  inconclusive: "Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.",
  contrary: "SubEtha's Verifier or front can obtain the response body.",
});

/** True exactly for one of the three states (an own key of the table; `"__proto__"`, `"toString"` and the like are not). */
export function isBodyPrivacyState(value: unknown): value is BodyPrivacyState {
  return typeof value === "string" && Object.hasOwn(BODY_PRIVACY_SENTENCES, value);
}

/** The state's sentence; throws `TypeError` for an unknown state (the public `bodyPrivacySentence` throws `WitnessFormatError`). */
function sentenceOf(state: BodyPrivacyState): string {
  if (!isBodyPrivacyState(state)) throw new TypeError("body-privacy state: one of demonstrated, inconclusive, contrary");
  return BODY_PRIVACY_SENTENCES[state];
}

/**
 * The state's sentence as a clause after a semicolon: no final period, and a lower-case first letter unless it is a
 * name. Throws `TypeError` for an unknown state.
 */
export function bodyPrivacyClause(state: BodyPrivacyState): string {
  const sentence = sentenceOf(state).slice(0, -1);
  return sentence.startsWith("SubEtha") ? sentence : `${sentence[0]!.toLowerCase()}${sentence.slice(1)}`;
}

/** The part of `WITNESS_NON_CLAIMS[1]` that does not depend on the state: everything up to the clause about the body. */
const WITNESS_VERIFIER_NON_CLAIM_PREFIX = "that the Verifier saw nothing of the call: it sees the full request, including its payment header, and the status line and receipt header; ";
/** That line's clause in the demonstrated state, as witness requirements section 6 words it (kept byte for byte). */
const WITNESS_VERIFIER_DEMONSTRATED_CLAUSE = "it does not see the response body through the protocol";

/**
 * `WITNESS_NON_CLAIMS[1]` (witness-executor mode) for a body-privacy state. Demonstrated: the committed line, byte for
 * byte. Inconclusive and contrary: the same line with its clause about the response body replaced by the state's
 * sentence as a clause (`bodyPrivacyClause`), as `workerExecutorNonClaims` and the requester's `modeNonClaims` do for
 * the request-visibility non-claim of the other two modes. Throws `TypeError` for an unknown state.
 */
export function witnessVerifierNonClaim(state: BodyPrivacyState): string {
  const clause = bodyPrivacyClause(state);
  return `${WITNESS_VERIFIER_NON_CLAIM_PREFIX}${state === "demonstrated" ? WITNESS_VERIFIER_DEMONSTRATED_CLAUSE : clause}`;
}
