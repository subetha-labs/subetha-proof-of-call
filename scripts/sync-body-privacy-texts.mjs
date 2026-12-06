#!/usr/bin/env node
/**
 * Generated body-privacy regions of the static texts (worker-executor tasks 4A "WD1 <-> WB"; requirements WM-7, WD-7;
 * design 11).
 *
 *   node scripts/sync-body-privacy-texts.mjs           rewrite every region for the release's BODY_PRIVACY_STATE
 *   node scripts/sync-body-privacy-texts.mjs --check   change nothing; exit 1 if a region differs, a marker is
 *                                                      malformed, a body-privacy sentence stands outside a region, an
 *                                                      allow-list entry is unused, or WD-5's run-record rule is broken
 *
 * Files: `README.md`, every `*.md` under `docs/`, `packages/toolkit/README.md`. Evidence files are never touched
 * (they are only read, for WD-5's rule: see "THE RULE" below).
 *
 * A region is one line's span
 *
 *   <!-- body-privacy:<id> -->TEXT<!-- /body-privacy:<id> -->
 *
 * where TEXT is exactly the text the protocol's function gives for the state, and nothing else. The ids and their
 * functions (the texts of all three states exist only in those functions; no static file holds another state's
 * wording):
 *
 *   sentence                       bodyPrivacySentence(state)                       packages/protocol (execution-grant.ts;
 *                                                                                   the state and the sentences are in
 *                                                                                   the leaf body-privacy.ts)
 *   worker-executor-disclosure     workerExecutorDisclosures(state)[1]              packages/protocol (design 11.1, line 4)
 *   witness-disclosure             witnessDisclosureWorkerExecutor(state)           packages/protocol (design 11.3)
 *   run-label-subetha              runLabel(true, undefined, state)                 packages/protocol (design 11.3, WD-5)
 *   requester-executor-disclosure  requesterExecutorWitnessDisclosure(state)        witness/src/gateway.ts (WS2; the
 *                                                                                   protocol module has no text of that
 *                                                                                   mode yet, and no alias is made)
 *
 * The rewrite changes the characters between an opening and its closing marker and nothing else; it is deterministic
 * and idempotent. Markers must open and close on the same line, with the same id, not nested; anything else is
 * reported and nothing is written.
 *
 * "A body-privacy sentence outside a region" is decided by `bodyPrivacyFindings` below, a regression guard over this
 * repository's texts, not a proof. After regions and HTML comments are removed and inline formatting is normalized as
 * task D1's scanner does (`normalizeBlock`: emphasis with asterisks or underscores, strong, strikethrough, code marks,
 * links and images to their text, inline HTML, entities, zero-width characters, Unicode spaces), with a fenced code
 * line as its own unit, each sentence is tested against `BODY_PATTERNS`. In a block that cites a validated run record
 * (WD-5, below) exactly that run's recorded label is taken out first; the rest of the block is still tested. The broad pattern errs on the side of
 * flagging: any sentence that names the response (response, body, plaintext, answer, result of the call), a word of
 * seeing, learning, receiving or secrecy (see, read, obtain, access, learn, observe, receive, view, disclose, reveal,
 * expose, leak, hide, private, secret, confidential, opaque, invisible, visible, encrypt, decrypt, know, prove,
 * unproven, demonstrate — matched by stem, so in any tense or form, negated, with a modal or "whether"; "see" and
 * "read" by their forms only, so that "seem" or "README" are not words of seeing) and a party of SubEtha's side (SubEtha, the
 * Verifier, the front, the witness, the protocol, an operator) is a hit unless it is an exact reviewed sentence of
 * `ALLOWED_OUTSIDE` on its file. Sentences about the request alone are not hits.
 * NOT covered (known gaps): a statement that names none of those parties ("nobody else can read the answer"), or uses
 * none of the listed verbs ("the Verifier gets nothing back"), or splits the subject and the object across two
 * sentences ("This is the Verifier. It never reads it."); words split or disguised (homoglyphs, "re-ad"); text in
 * images; files outside the three named here (the live pages and the exported `/hire` texts are task D1's scanner's).
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const BODY_PRIVACY_STATES = Object.freeze(["demonstrated", "inconclusive", "contrary"]);
export const REGION_IDS = Object.freeze(["sentence", "worker-executor-disclosure", "requester-executor-disclosure", "witness-disclosure", "run-label-subetha"]);

/** The files the generator owns regions in, relative to `root`, in a fixed order. */
export function documentationFiles(root) {
  const docs = [];
  const walk = (dir) => {
    for (const name of readdirSync(path.join(root, dir)).sort()) {
      const relative = path.join(dir, name);
      const stat = statSync(path.join(root, relative));
      if (stat.isDirectory()) walk(relative);
      else if (stat.isFile() && name.endsWith(".md")) docs.push(relative);
    }
  };
  walk("docs");
  return ["README.md", ...docs, path.join("packages", "toolkit", "README.md")];
}

/**
 * The text of every region id for one state, from the functions given (the protocol's and the witness's own). Throws
 * for an unknown state (the functions do) and for a text a region cannot hold (a line break or a comment marker).
 */
export function regionTexts(fns, state) {
  if (!BODY_PRIVACY_STATES.includes(state)) throw new Error(`unknown body-privacy state: ${String(state)}`);
  const texts = {
    sentence: fns.bodyPrivacySentence(state),
    "worker-executor-disclosure": fns.workerExecutorDisclosures(state)[1],
    "requester-executor-disclosure": fns.requesterExecutorWitnessDisclosure(state),
    "witness-disclosure": fns.witnessDisclosureWorkerExecutor(state),
    "run-label-subetha": fns.runLabel(true, undefined, state),
  };
  for (const id of REGION_IDS) {
    const text = texts[id];
    if (typeof text !== "string" || text.length === 0 || /[\r\n]/.test(text) || text.includes("<!--") || text.includes("-->")) throw new Error(`region ${id}: not a one-line text`);
  }
  return Object.freeze(texts);
}

const MARKER = /<!--\s*(\/?)body-privacy:([^\s>]*)\s*-->/g;
const STRICT_OPEN = (id) => `<!-- body-privacy:${id} -->`;
const STRICT_CLOSE = (id) => `<!-- /body-privacy:${id} -->`;

/**
 * The regions of one file: `{ regions: [{ id, line, start, end }], problems: [string] }`, where `start..end` is the
 * span of the text between the two markers. Any marker that is not exactly an opening or a closing of a known id, an
 * opening without its closing on the same line, a closing without an opening, or a region inside a region is a
 * problem.
 */
export function parseRegions(text, file = "<text>") {
  const regions = [];
  const problems = [];
  const lines = text.split("\n");
  let offset = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    let open;
    for (const match of line.matchAll(MARKER)) {
      const where = `${file}:${index + 1}`;
      const [whole, slash, id] = match;
      const closing = slash === "/";
      if (!REGION_IDS.includes(id)) {
        problems.push(`${where}: unknown region id "${id}"`);
        continue;
      }
      if (whole !== (closing ? STRICT_CLOSE(id) : STRICT_OPEN(id))) {
        problems.push(`${where}: marker not written exactly as ${closing ? STRICT_CLOSE(id) : STRICT_OPEN(id)}`);
        continue;
      }
      if (!closing) {
        if (open !== undefined) problems.push(`${where}: region "${id}" opened inside region "${open.id}"`);
        open = { id, start: offset + match.index + whole.length };
        continue;
      }
      if (open === undefined) problems.push(`${where}: closing marker of "${id}" without an opening`);
      else if (open.id !== id) problems.push(`${where}: region "${open.id}" closed as "${id}"`);
      else regions.push({ id, line: index + 1, start: open.start, end: offset + match.index });
      open = undefined;
    }
    if (open !== undefined) problems.push(`${file}:${index + 1}: region "${open.id}" not closed on its line`);
    offset += line.length + 1;
  }
  // Any other spelling of a marker (for example without the colon) is refused too: it would look like a region.
  for (const [index, line] of lines.entries()) {
    const loose = line.replace(MARKER, "");
    if (/body-privacy/i.test(loose) && /<!--/.test(loose)) problems.push(`${file}:${index + 1}: a comment naming body-privacy that is not a region marker`);
  }
  return { regions, problems };
}

/** The file's text with every region's content set to the state's text. Unchanged text outside the markers. */
export function rewriteRegions(text, texts, file = "<text>") {
  const { regions, problems } = parseRegions(text, file);
  if (problems.length > 0) return { text, problems };
  let out = "";
  let at = 0;
  for (const region of regions) {
    out += text.slice(at, region.start) + texts[region.id];
    at = region.end;
  }
  out += text.slice(at);
  return { text: out, problems: [] };
}

/** The regions whose content differs from the state's text. */
export function regionDifferences(text, texts, file = "<text>") {
  const { regions, problems } = parseRegions(text, file);
  return [...problems, ...regions.filter((region) => text.slice(region.start, region.end) !== texts[region.id]).map((region) => `${file}:${region.line}: region "${region.id}" differs from the text of the release's state`)];
}

/**
 * Body-privacy statements, matched case-insensitively on one sentence (whitespace runs match one space):
 *  - the response body together with the Verifier, the front, SubEtha, the protocol or a disclosure;
 *  - obtaining or disclosing the response body, whoever the subject;
 *  - a negated "see(s) the response" (cannot, never, does not, did not, without seeing);
 *  - "not disclosed to" SubEtha or the Verifier;
 *  - the broad pattern: a party of SubEtha's side, the response and a word of seeing or secrecy (see the header).
 * WD-5's run labels are checked by `runRecordProblems`, not here: a citation carries its run's historical label.
 */
/** The object: what an API answered. "Request" alone is not an object here: who sees the request is not body privacy. */
const RESPONSE_OBJECT = /\b(responses?|response\s+body|body(?!-privacy)|bodies|plaintext|answers?|result\s+of\s+the\s+call)\b/i;
/** A word of seeing, learning, holding or keeping secret, in any form and with or without negation or a modal. */
const VISIBILITY =
  /\b(see|sees|seeing|seen|saw|read|reads|reading|readable|obtain\w*|access\w*|learn\w*|observ\w*|receiv\w*|view\w*|disclos\w*|reveal\w*|expos\w*|leak\w*|hide|hides|hid|hidden|hiding|privat\w*|privacy|secre\w*|confidential\w*|opaque\w*|invisib\w*|visib\w*|encrypt\w*|decrypt\w*|know\w*|knew|unproven|prove|proves|proved|proven|proving|demonstrat\w*)\b/i;
/** A party of SubEtha's side, or the protocol itself. */
const SUBETHA_PARTY = /\b(subetha\w*|verifiers?|front|witness\w*|protocol|operators?|operates|operated)\b/i;

export const BODY_PATTERNS = Object.freeze([
  { name: "response body with the Verifier, front, SubEtha, protocol or disclosure", test: (s) => /response\s+body/i.test(s) && /\b(verifier|front|subetha|protocol|disclos\w*)\b/i.test(s) },
  { name: "obtaining or disclosing the response body", test: (s) => /\b(obtain|obtains|obtained|disclose|discloses|disclosed)\s+(the\s+)?response\s+body/i.test(s) },
  { name: "negated seeing of the response", test: (s) => /\b(cannot|can't|never|not|n't)\s+(see|sees|saw|seen)\s+(the\s+)?(response|request\s+or\s+(the\s+)?response)/i.test(s) },
  { name: "without seeing the response", test: (s) => /without\s+seeing\b[^.]*\bresponse/i.test(s) },
  { name: "not disclosed to SubEtha or the Verifier", test: (s) => /not\s+disclosed\s+to\s+(subetha|the\s+verifier)/i.test(s) },
  {
    name: "who can see the response (a party of SubEtha's, the response, a word of seeing or secrecy)",
    test: (s) => RESPONSE_OBJECT.test(s) && VISIBILITY.test(s) && SUBETHA_PARTY.test(s),
  },
]);

/**
 * Markdown blocks (paragraphs, list items, table rows, headings, each fenced code line), not yet normalized.
 * `regions: "drop"` replaces each region, markers included, by a block break; `"keep"` keeps its content and drops
 * only the markers.
 */
function rawBlocks(text, regions) {
  const parsed = parseRegions(text).regions;
  let stripped = "";
  let at = 0;
  for (const region of parsed) {
    const openStart = text.lastIndexOf("<!--", region.start - 1);
    const closeEnd = text.indexOf("-->", region.end) + 3;
    stripped += regions === "drop" ? `${text.slice(at, openStart)}\n\n` : `${text.slice(at, openStart)}${text.slice(region.start, region.end)}`;
    at = closeEnd;
  }
  stripped += text.slice(at);
  stripped = stripped.replace(/<!--[\s\S]*?-->/g, " ");
  const blocks = [];
  let current = [];
  const flush = () => {
    if (current.length > 0) blocks.push(current.join(" "));
    current = [];
  };
  let fence;
  for (const raw of stripped.split("\n")) {
    // A fenced code line (a diagram, a command) is scanned as a unit of its own, never joined to its neighbours.
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    if (fence !== undefined) {
      if (marker !== null && marker[1][0] === fence[0] && marker[1].length >= fence.length && raw.trim() === marker[1]) fence = undefined;
      else if (raw.trim() !== "") blocks.push(raw.trim());
      continue;
    }
    if (marker !== null) {
      flush();
      fence = marker[1];
      continue;
    }
    const line = raw.trim().replace(/^(>\s?)+/, "").trim();
    if (line === "") flush();
    else if (/^(\||#|[-*+]\s|\d+\.\s)/.test(line)) {
      flush();
      current.push(line.replace(/^([-*+]|\d+\.)\s+/, ""));
    } else current.push(line);
  }
  flush();
  return blocks;
}

/** A block as a reader sees it. `keepLinks`: a link's target is kept after its text (a citation may be only a link). */
function normalizeBlock(block, keepLinks = false) {
  // The approach of task D1's scanner (tests/hire-page/disclosure-texts.test.ts: `inlineMarkdown`, `decodeEntities`,
  // `fold`): images and links to their text, reference links, inline HTML removed, emphasis, strong, strikethrough and
  // code marks removed (asterisk, underscore, tilde, backtick), named and numeric entities decoded, zero-width
  // characters and soft hyphens removed, Unicode spaces folded, whitespace collapsed.
  const inline = block
    .replace(/!\[([^\]]*)\]\(([^)]*)\)/g, keepLinks ? "$1 ($2)" : "$1")
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, keepLinks ? "$1 ($2)" : "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/[*~`]/g, "")
    // The underscore is excluded from the neighbour class, so that strong `__x__` loses both underscores; D1's
    // `inlineMarkdown` has the same rule (it left one, "x_", until the WITNESS_NON_CLAIMS follow-up).
    .replace(/(^|[^\p{L}\p{N}_])_+|_+(?=[^\p{L}\p{N}_]|$)/gu, "$1");
  return fold(decodeEntities(inline)).replace(/\s+/g, " ").trim();
}

const NAMED_ENTITIES = Object.freeze({
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", shy: String.fromCharCode(0xad), zwj: "", zwnj: "",
  ndash: "–", mdash: "—", hellip: "…", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", laquo: "«", raquo: "»", middot: "·",
});
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, entity) => {
    if (entity.startsWith("#")) {
      const code = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    return Object.hasOwn(NAMED_ENTITIES, entity.toLowerCase()) ? NAMED_ENTITIES[entity.toLowerCase()] : whole;
  });
}
/** Zero-width characters and soft hyphens removed; Unicode spaces to a space. */
const ZERO_WIDTH = new RegExp("[\\u200B-\\u200D\\u2060\\uFEFF\\u00AD]", "g");
const UNICODE_SPACES = new RegExp("[\\u00A0\\u1680\\u2000-\\u200A\\u202F\\u205F\\u3000]", "g");
const fold = (text) => text.replace(ZERO_WIDTH, "").replace(UNICODE_SPACES, " ");

/**
 * Markdown and HTML reduced to what a reader sees, regions and comments removed; one string per sentence.
 * `runs` (a Map from a run record's name to `{ label }`, validated by `runRecords`): in a block that cites a run
 * record, exactly that run's recorded label is taken out before the split — a VALIDATED historical label, nothing
 * else; the rest of the block is scanned as usual. Without `runs` nothing is taken out.
 */
export function sentencesOutsideRegions(text, runs) {
  return rawBlocks(text, "drop")
    .map((block) => {
      let plain = normalizeBlock(block);
      if (runs === undefined || runs.size === 0) return plain;
      const linked = normalizeBlock(block, true);
      for (const [name, run] of runs) if (linked.includes(name)) plain = plain.split(run.label).join(" ");
      return plain.replace(/\s+/g, " ").trim();
    })
    .flatMap((block) => block.split(/(?<=[.!?|])\s+(?=[A-Z"“(\[|])/))
    .filter((sentence) => sentence !== "" && sentence !== ".");
}

/** The blocks a reader sees, region contents included, link targets kept: where citations are looked for. */
export function visibleBlocks(text) {
  return rawBlocks(text, "keep").map((block) => normalizeBlock(block, true)).filter((block) => block !== "");
}

/**
 * Sentences outside regions that the patterns flag although they are not about what SubEtha's Verifier or front can
 * obtain: each exact (normalized) sentence, on its one file, with its reason. How they are told apart: the sentence's
 * subject is another party — SubEtha's EXECUTOR in witness-executor mode (it sees the response by design: that is a
 * disclosure about a different program, not body privacy), the WORKER, its operator or the provider (they learn the
 * response after verification), or the REQUESTER (its own decryption) — or the words coincide (the record, the quotes,
 * the non-claims list). A new or changed sentence is a hit until it is reviewed and listed again; an entry no file uses
 * is reported by `syncTree`.
 */
const EXECUTOR = "witness-executor mode: SubEtha's executor sees the response by design; a disclosure about another program than the Verifier and front";
const WORKER = "who learns the response after verification (the worker, whoever operates it, the provider), not the Verifier or front";
const WORKER_EXECUTOR = "worker-executor mode: the hired worker (and whoever operates it, SubEtha when it does) reads the response during the call, before the requester verifies it; a disclosure about the worker, not about the Verifier or front";
const LOCAL_FLOW = "the local flow, where the worker's own process is the TLS client and sees the response, and the witness flow, where the worker receives it after verification; nothing about the Verifier or front";
const REQUESTER = "the requester's own decryption or receipt of the response; nothing about the Verifier or front";
const COINCIDENT = "the words coincide: the sentence is about the record, the quotes or the non-claims list, not about who can read a response";
export const ALLOWED_OUTSIDE = Object.freeze([
  { file: "README.md", reason: COINCIDENT, sentence: "Your agent hires another agent — found by its ENS name — gives it a budget and the paid APIs it may use, and afterwards audits its own record: which calls it paid, which SubEtha's zkTLS witness saw, which quoted values match those responses." },
  { file: "README.md", reason: REQUESTER, sentence: 'A call is verified when the API the requester named was called with the payment credential issued for that purchase, inside a TLS session that SubEtha\'s servers ran and observed (SubEtha is the "witness"; the technique is zkTLS), the API answered 200, and the requester decrypted the response with its own key.' },
  { file: "docs/TRY-IT.md", reason: COINCIDENT, sentence: "Read a recorded run: evidence/witness-hire-20261204T1801Z.md — two hires on the public /hire page: each paid call verified, 6 of 6 and 3 of 3 quotes matched (the no-call contrast with the same answer: 0 of 6, 0 of 3), transactions linked." },
  { file: "docs/HOW-IT-WORKS.md", reason: REQUESTER, sentence: 'S\'s executor runs the TLS session under S\'s Verifier (in "proxy mode": S connects to the API and relays the encrypted traffic, so S\'s network path to the API is trusted too) and returns an encrypted proof bundle; R verifies the proof, decrypts its own copy, hands W the verified response, and finally checks W\'s signed answer and each value it quotes.' },
  { file: "docs/PROOF-SCOPE.md", reason: EXECUTOR, sentence: "witness-executor (the public witness and /hire): SubEtha's executor runs the TLS client and sees the request and response in plaintext." },
  { file: "docs/PROOF-SCOPE.md", reason: WORKER, sentence: "Afterwards the requester supplies the response to the worker it hired; whoever operates that worker or the provider learns it, and that is SubEtha when SubEtha operates either (it operates the demonstration workers)." },
  { file: "docs/PROOF-SCOPE.md", reason: COINCIDENT, sentence: "Where the same points travel: /hire prints them as disclosures; the toolkit README has a shorter trust statement; each verdict carries nonClaims (witness calls add the witness points, hire verdicts the ENS signature scope and, on /hire, the common operator; local-flow verdicts keep their earlier list; the two recorded /hire answers predate these lines and state the same points in their disclosures)." },
  { file: "docs/HOW-IT-WORKS.md", reason: WORKER_EXECUTOR, sentence: "Whoever operates the worker, and its model provider if it uses one, can see the response." },
  { file: "docs/HOW-IT-WORKS.md", reason: WORKER_EXECUTOR, sentence: "When SubEtha operates the worker (as it operates the demonstration workers of the other modes), SubEtha sees the response as the worker." },
  { file: "docs/ARCHITECTURE.md", reason: EXECUTOR, sentence: "SubEtha's executor sees every request and response in plaintext; the ENS signature says only that the key the name resolved to when hired accepted the task and signed the answer, not who runs the agent or that the answer is correct; one session per purchase and plaintext removal are operational promises, not cryptographic guarantees; a paid call can end without a proof and is not refunded." },
  { file: "docs/ARCHITECTURE.md", reason: WORKER, sentence: "Afterwards R supplies the response to the worker; whoever operates the worker or the provider learns it." },
  { file: "docs/ARCHITECTURE.md", reason: LOCAL_FLOW, sentence: "In the local flow the worker's process runs the API call as the TLS client under the Router's Verifier and returns the proof bundle; in the witness flow it only names the API and receives the verified response from A." },
  { file: "docs/ARCHITECTURE.md", reason: COINCIDENT, sentence: "Verdicts carry the local flow's nonClaims list, and verdicts of calls made through the witness append the witness-specific non-claims (executor plaintext, the Verifier's view, trust in SubEtha's witness, no independence of the worker from it; for a hire, the ENS signature's scope; on /hire, the common operator)." },
  { file: "docs/SUBMISSION.md", reason: COINCIDENT, sentence: "Your agent hires another agent found by its ENS name, gives it a budget and the paid APIs it may use, then audits its own record: which calls it paid, which SubEtha's zkTLS witness saw, which quoted values match those responses." },
  { file: "docs/SUBMISSION.md", reason: REQUESTER, sentence: "SubEtha's witness runs the call's TLS session under its zkTLS Verifier and returns an encrypted proof bundle; the requester verifies it, decrypts its own copy and passes the verified response to the worker." },
  { file: "docs/SUBMISSION.md", reason: EXECUTOR, sentence: "privacy from SubEtha: the executor sees the request and response in plaintext; the Verifier sees the request including its payment header (and the status line and receipt header); plaintext removal is an operational control." },
  { file: "docs/SUBMISSION.md", reason: REQUESTER, sentence: "zkTLS: the Router's Verifier (TLSNotary-based, proxy mode) witnesses the executor's TLS session; the response is encrypted to the requester's key and bound to the session." },
  { file: "packages/toolkit/README.md", reason: EXECUTOR, sentence: "witness-executor mode (the released toolkit): SubEtha's witness sees the request and the response of every paid call in plaintext while it runs the TLS session and the proof." },
  { file: "packages/toolkit/README.md", reason: WORKER, sentence: "The worker you hire receives the response afterwards, and whoever operates it or the provider learns it." },
  { file: "docs/PROOF-SCOPE.md", reason: REQUESTER, sentence: "A verified call: the mandated API (host, path, method) was called with the upstream payment credential issued for this purchase, in a TLS session its Verifier witnessed and that SubEtha's executor ran (witness-executor) or the requester's own machine ran (requester-executor); it answered 200; the requester verified the proof and decrypted the response with its own key." },
  { file: "docs/ARCHITECTURE.md", reason: REQUESTER, sentence: "One hire, in order: R resolves W's name (address, agent-endpoint[mcp], agent-context) at one block → W signs its acceptance with the resolved key (else nothing is paid) → W asks for one permitted API → R reserves a slot, takes a quote, checks it against the mandate, reserves the amount in its ledger, signs the payment → R signs an execution request as the purchase's payer → S checks payer, ownership and the final order against the Router's own state, runs one TLS session under the Verifier and proves it → R collects the bundle, has the Router attest it, verifies the proof and decrypts the exact attested bytes → R supplies the verified response to W → W returns a signed answer → R checks the signature, matches quotes and writes the verdict. audit_task re-derives every check from the saved evidence offline." },
  { file: "docs/SUBMISSION.md", reason: REQUESTER, sentence: "To a requester who trusts SubEtha's witness, the record proves that each verified call went to the mandated API with the credential paid for it, in a TLS session SubEtha's executor ran and its Verifier witnessed, and that the requester verified the proof and decrypted the response itself; which quoted values are whole values of those responses; every call the requester reserved budget for, from its own ledger; and that the key the ENS name resolved to when hired accepted this task and signed this answer." },
  { file: "packages/toolkit/README.md", reason: REQUESTER, sentence: "In the released toolkit (0.1.2) the call's TLS session runs on SubEtha's witness (witness-executor mode), and the zkTLS proof is verified on your machine before you decrypt the response." },
  { file: "packages/toolkit/README.md", reason: EXECUTOR, sentence: "It continues only with --mode witness-executor --acknowledge-executor-plaintext (interactively: by typing witness-executor after the notice that SubEtha's executor will see the request and the response in plaintext)." },
]);
const allowedOutside = (file, sentence) => ALLOWED_OUTSIDE.some((entry) => entry.file === file && entry.sentence === sentence);

/**
 * Sentences outside regions that state something about body privacy: `[{ file, sentence, pattern }]`. `runs`: the
 * validated run records (see `sentencesOutsideRegions`), so that a citation's exact historical label is not a finding.
 */
export function bodyPrivacyFindings(text, file = "<text>", runs = undefined) {
  return sentencesOutsideRegions(text, runs).flatMap((sentence) => (allowedOutside(file, sentence) ? [] : BODY_PATTERNS.filter((pattern) => pattern.test(sentence)).map((pattern) => ({ file, sentence, pattern: pattern.name }))));
}

// ---------------------------------------------------------------------------------------------------------------
// WD-5: run records and their citations (a closed rule; the rollout tasks write their evidence files to it)
// ---------------------------------------------------------------------------------------------------------------

/**
 * THE RULE.
 *  1. Every `evidence/worker-executor-*.md` has exactly one line that is exactly `RECORD_KIND_RUN` or
 *     `RECORD_KIND_GATE`. Undeclared is a problem. A run of this mode is recorded only in such a file; any other
 *     evidence file with a record-kind line or a state line is a problem.
 *  2. A run record has exactly one line `Body-privacy state at the time of the run: <demonstrated|inconclusive|
 *     contrary>` and carries the label of that state (WD-5): SubEtha's, `runLabel(true, undefined, state)` exactly,
 *     or an operator's, `The worker in this run was operated by "<name>", not by SubEtha.` plus, only for
 *     "demonstrated", the past-tense body sentence. Demonstrated wording in a run of another state is a problem.
 *     "SubEtha did (does) not see the response" is allowed only in a demonstrated run with an operator's label and,
 *     in the same paragraph, D-2's trust statement ("a statement to someone (a requester) who trusts SubEtha").
 *  3. A gate record carries no state line and no run label.
 *  4. CITATIONS: every paragraph, list item or table row of the documentation files, of `specs/README.md` and of
 *     every evidence file that names a run record (its file name, with or without `.md`, also only as a link target)
 *     contains that run's label, as recorded in the run record, in the same block. Labels are historical: a cited
 *     run keeps the label of the state it recorded, whatever the release's state is now.
 *  5. A run label (SubEtha's or an operator's) outside a generated region stands only in a block that cites a run
 *     record.
 */
export const RECORD_KIND_RUN = "Record kind: run of worker-executor mode";
export const RECORD_KIND_GATE = "Record kind: experiment or gate (no run of worker-executor mode)";
const STATE_LINE = /^Body-privacy state at the time of the run: (demonstrated|inconclusive|contrary)$/;
const LABEL_LIKE = /operated the worker in this run|The worker in this run was operated by/i;
const TRUST_D2 = /statement to (someone|a requester) who trusts SubEtha/i;
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The run labels of every state, from the protocol's `runLabel`. */
export function runLabels(fns) {
  const labels = {};
  for (const state of BODY_PRIVACY_STATES) {
    const operator = fns.runLabel(false, "x", state);
    const end = operator.indexOf("not by SubEtha.") + "not by SubEtha.".length;
    labels[state] = Object.freeze({ subetha: fns.runLabel(true, undefined, state), operatorSuffix: operator.slice(end) });
  }
  return Object.freeze(labels);
}

/** The label a run record carries for `state`, or undefined. */
function labelIn(flat, state, labels) {
  if (flat.includes(labels[state].subetha)) return labels[state].subetha;
  const match = new RegExp(`The worker in this run was operated by "(?:[^"\\\\]|\\\\.){1,200}", not by SubEtha\\.${escapeRegex(labels[state].operatorSuffix)}`).exec(flat);
  return match === null ? undefined : match[0];
}

function evidenceNames(root) {
  try {
    return readdirSync(path.join(root, "evidence")).filter((name) => name.endsWith(".md")).sort();
  } catch {
    return [];
  }
}

/** Every problem of rule 1–5 over `root` (see THE RULE above). */
export function runRecordProblems(root, labels) {
  return runRecords(root, labels).problems;
}

/**
 * The run records under `root/evidence` with a valid label (`runs`: name without `.md` -> `{ state, label }`), and
 * every problem of rule 1–5.
 */
export function runRecords(root, labels) {
  const problems = [];
  const runs = new Map();
  const evidence = evidenceNames(root).map((name) => [name, readFileSync(path.join(root, "evidence", name), "utf8")]);
  for (const [name, text] of evidence) {
    const lines = text.split(/\r?\n/);
    const kinds = lines.filter((line) => line === RECORD_KIND_RUN || line === RECORD_KIND_GATE);
    const states = lines.flatMap((line) => {
      const match = STATE_LINE.exec(line);
      return match === null ? [] : [match[1]];
    });
    const flat = text.replace(/\s+/g, " ");
    const where = `evidence/${name}`;
    if (!name.startsWith("worker-executor-")) {
      if (kinds.length > 0 || states.length > 0) problems.push(`${where}: a record of worker-executor mode must be named evidence/worker-executor-*.md`);
      continue;
    }
    if (kinds.length !== 1) {
      problems.push(`${where}: needs exactly one line "${RECORD_KIND_RUN}" or "${RECORD_KIND_GATE}"`);
      continue;
    }
    if (kinds[0] === RECORD_KIND_GATE) {
      if (states.length > 0 || LABEL_LIKE.test(flat)) problems.push(`${where}: a gate record carries no body-privacy state and no run label`);
      continue;
    }
    if (states.length !== 1) {
      problems.push(`${where}: a run record needs exactly one line "Body-privacy state at the time of the run: <state>"`);
      continue;
    }
    const state = states[0];
    const label = labelIn(flat, state, labels);
    if (label === undefined) problems.push(`${where}: no WD-5 label of the state "${state}"`);
    else runs.set(name.slice(0, -3), { state, label });
    if (state !== "demonstrated" && /(does|did) not disclose the response body/i.test(flat)) problems.push(`${where}: demonstrated wording in a run of the state "${state}"`);
    const claims = /(?<!not that )SubEtha (did|does) not see the response/i;
    if (claims.test(flat)) {
      const operatorLabel = label !== undefined && label !== labels[state].subetha;
      // EVERY paragraph that makes the claim carries D-2's trust statement itself.
      const paragraphs = text.split(/\n\s*\n/).map((paragraph) => paragraph.replace(/\s+/g, " "));
      const qualified = paragraphs.filter((paragraph) => claims.test(paragraph)).every((paragraph) => TRUST_D2.test(paragraph));
      if (state !== "demonstrated" || !operatorLabel || !qualified) problems.push(`${where}: "SubEtha did not see the response" needs a demonstrated run, an operator's label and D-2's trust statement in every paragraph that says it`);
    }
  }
  const citing = [...documentationFiles(root), ...(existsFile(root, "specs/README.md") ? ["specs/README.md"] : []), ...evidence.map(([name]) => path.join("evidence", name))];
  for (const file of citing) {
    const text = readFileSync(path.join(root, file), "utf8");
    const self = path.basename(file, ".md");
    const citedIn = (block) => [...runs.keys()].filter((run) => run !== self && block.includes(run));
    for (const block of visibleBlocks(text)) {
      for (const run of citedIn(block)) if (!block.includes(runs.get(run).label)) problems.push(`${file}: cites ${run} without its label ("${runs.get(run).label}")`);
    }
    if (runs.has(self)) continue;
    for (const block of rawBlocks(text, "drop").map((entry) => normalizeBlock(entry, true))) {
      if (LABEL_LIKE.test(block) && citedIn(block).length === 0) problems.push(`${file}: a run label outside a generated region, in a block that cites no run record: "${block.slice(0, 160)}"`);
    }
  }
  return { problems, runs };
}

function existsFile(root, relative) {
  try {
    return statSync(path.join(root, relative)).isFile();
  } catch {
    return false;
  }
}

/** Allow-list entries that no sentence of `contents` uses (a changed sentence must be reviewed and listed again). */
export function unusedAllowances(contents) {
  return ALLOWED_OUTSIDE.filter((entry) => !contents.some(([file, text]) => file === entry.file && sentencesOutsideRegions(text).includes(entry.sentence))).map((entry) => `${entry.file}: allow-list entry no longer used: "${entry.sentence}"`);
}

/**
 * Runs over `root`'s documentation files. `check`: nothing is written. Otherwise each file whose regions differ is
 * rewritten (only when none of the files has a malformed marker). Returns `{ changed, problems }`: `changed` the files
 * that differ (written unless `check`), `problems` every malformed marker, differing region (with `check`),
 * body-privacy sentence outside a region, unused allow-list entry and, with `labels`, every WD-5 problem.
 */
export function syncTree(root, texts, { check, labels }) {
  const files = documentationFiles(root);
  const contents = files.map((file) => [file, readFileSync(path.join(root, file), "utf8")]);
  const problems = [];
  const rewrites = [];
  for (const [file, text] of contents) {
    const result = rewriteRegions(text, texts, file);
    problems.push(...result.problems);
    if (result.problems.length === 0 && result.text !== text) rewrites.push([file, result.text]);
  }
  const malformed = problems.length > 0;
  if (check) for (const [file, text] of contents) problems.push(...regionDifferences(text, texts, file).filter((problem) => !problems.includes(problem)));
  else if (!malformed) for (const [file, text] of rewrites) writeFileSync(path.join(root, file), text);
  // WD-5 (`labels` from `runLabels`): run records under `root/evidence` and every citation of them. A citation's exact,
  // validated historical label is then not a body-privacy finding; the rest of its block is.
  const records = labels === undefined ? undefined : runRecords(root, labels);
  for (const [file, text] of contents) for (const finding of bodyPrivacyFindings(text, file, records?.runs)) problems.push(`${file}: body-privacy sentence outside a region (${finding.pattern}): "${finding.sentence}"`);
  problems.push(...unusedAllowances(contents));
  if (records !== undefined) problems.push(...records.problems);
  return { changed: rewrites.map(([file]) => file), problems, written: !check && !malformed };
}

/** The text functions, loaded from the repository's TypeScript sources (tsx's loader; nothing is compiled to disk). */
export async function loadTextFunctions(root) {
  const { tsImport } = await import("tsx/esm/api");
  const parent = pathToFileURL(path.join(root, "package.json")).href;
  const protocol = await tsImport(pathToFileURL(path.join(root, "packages", "protocol", "src", "index.ts")).href, parent);
  const gateway = await tsImport(pathToFileURL(path.join(root, "witness", "src", "gateway.ts")).href, parent);
  return {
    state: protocol.BODY_PRIVACY_STATE,
    fns: {
      bodyPrivacySentence: protocol.bodyPrivacySentence,
      workerExecutorDisclosures: protocol.workerExecutorDisclosures,
      witnessDisclosureWorkerExecutor: protocol.witnessDisclosureWorkerExecutor,
      runLabel: protocol.runLabel,
      requesterExecutorWitnessDisclosure: gateway.requesterExecutorWitnessDisclosure,
    },
  };
}

async function main(argv) {
  const args = argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
    process.stderr.write("usage: node scripts/sync-body-privacy-texts.mjs [--check]\n");
    return 2;
  }
  const check = args[0] === "--check";
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { state, fns } = await loadTextFunctions(root);
  const texts = regionTexts(fns, state);
  const { changed, problems, written } = syncTree(root, texts, { check, labels: runLabels(fns) });
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (check) {
    process.stdout.write(problems.length === 0 ? `body-privacy regions: all match the state "${state}"\n` : `body-privacy regions: ${problems.length} problem(s) for the state "${state}"\n`);
  } else {
    process.stdout.write(written ? `body-privacy regions written for the state "${state}": ${changed.length === 0 ? "no file changed" : changed.join(", ")}\n` : "nothing written: fix the markers first\n");
  }
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`sync-body-privacy-texts: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
