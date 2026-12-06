/**
 * Task D1 of the requester-executor increment (requirements C-3, D-1…D-7, Z-12, O-5; design 8.4, 8.5, 14.6): the
 * `/hire` mode disclosure and mode label; the forbidden phrases of D-3 and the body-privacy wording over the
 * documentation, the page assets and the exported `/hire` texts; and the stage lines of D-5, derived from the RECORDS.
 * Strings that the code exports are compared with the export, never with a retyped copy.
 *
 * THE SCANNER is a regression guard over this repository's own texts, not a proof that no claim can be written.
 * Implemented normalizations: Markdown joined into paragraphs, list items, table rows, headings, blockquote paragraphs
 * and code-block lines, with inline formatting removed (emphasis and strong `*` `_`, strikethrough `~`, code
 * backticks, links and images reduced to their text, inline HTML tags removed); HTML split at block elements with tags
 * removed, plus the attributes content, alt, title, aria-label, placeholder (double-, single- or unquoted); named and
 * numeric character references decoded everywhere; JS/TS string literals with escapes decoded (\n \t \xNN \uNNNN
 * \u{…}), literals joined by `+` across whitespace and comments treated as one, template literals with substitutions
 * scanned as their static parts joined by a space, comments ignored; Unicode spaces folded to a space, zero-width
 * characters and soft hyphens removed; whitespace collapsed; split into sentences; matched case-insensitively.
 * NOT covered (known evasions): text inside images or other binary assets, homoglyphs (e.g. Cyrillic letters), text
 * assembled at run time by code other than `+` of literals, CSS-generated content, words split by other characters
 * (e.g. "trust-less"), and paraphrases of a forbidden claim that use none of the listed phrases.
 *
 * RECORD FORMATS this test reads (the tasks that write the records must use them exactly). They are CLOSED and read on
 * the RAW text, with no Markdown interpretation; everything else is "not recorded" (fail-closed). "Comment marker or
 * fence line" below means: the text `<!--`, the text `-->`, or a line whose start, after leading whitespace, is three
 * or more backticks or tildes.
 *
 *  1. Execution record, `specs/requester-executor-tasks.md`, section 10 = the raw text from the line
 *     `## 10. Execution record` to the next line starting with `## ` (or the end of the file). If the section contains
 *     a comment marker or a fence line, NO row of it counts and the records are unreadable: every stage line fails
 *     until the section is fixed. (Comments and fences elsewhere in the document do not matter.) A task has a row only
 *     when exactly one line of the section starts a row of that task id, and that line has exactly the six cells
 *     `| <task> | <branch> | <commit> | <rounds> | <Outcome> | <Notes> |`; a task id in two rows is not recorded.
 *     A task counts as approved only when its Outcome cell is exactly `APPROVE`. A result is recorded
 *     only when the Notes cell STARTS with one backticked token whose whole content is an allowed value, and the rest
 *     of the cell names no other result identifier (`RT-<n>` or `A-<n>`, backticked or not) and has no word "Template":
 *       E2  `RT-14: passed`  or  `RT-14: partly met (no Router)`
 *       E3  `A-6 (a): passed`
 *       F1  `A-2: passed`
 *       ZF  `A-7: passed`
 *     B1, B2, C1, C2, C3 (the mode's code), CZ1, CZ2 (zUSDC's code) and F2 need only the exact `APPROVE`.
 *  2. Evidence file: it records `<ID>` as passed only when (a) exactly one raw line equals
 *     `Recorded outcome: <ID>: PASSED` (a trailing CR removed; no other trimming, no leading whitespace), (b) the text
 *     `Recorded outcome: <ID>:` occurs exactly once in the whole file, and (c) the file contains no comment marker and
 *     no fence line at all. An evidence file that shows commands or logs uses indented text (four spaces) or plain
 *     paragraphs, never fences or HTML comments. Any other value (FAILED, PARTLY MET), a second mention, or text
 *     around the line: not recorded. The files and ids:
 *       evidence/requester-executor-f1-a2.md          A-2-ACTIVATED (owner authorization recorded; the witness runs the
 *                                                      mode at `restricted` behind the proxy), A-2 (the paid run passed)
 *       evidence/requester-executor-f2-availability.md F2 (the mode at `1` and the toolkit release)
 *       evidence/zusdc-zf-a7.md                        A-7-ACTIVATED, A-7, A-7-AVAILABLE (zUSDC's public availability)
 *
 * The stage follows from those records alone (`recordedStage`); each document's stage line must be EXACTLY the
 * wording of that stage (`expectedStageLine`). Task S updates the lines after each of E2, E3, F1, F2 and ZF.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { llmsTxt } from "../../live/src/guide.js";
import { HIRE_DISCLOSURES, HIRE_EXECUTION_MODE, HIRE_NON_CLAIMS, hireNoscript } from "../../live/src/hire.js";
import { BODY_PRIVACY_STATE, bodyPrivacySentence, WITNESS_NON_CLAIMS } from "../../packages/protocol/src/index.js";
import { MODE_LINES } from "../../packages/toolkit/src/setup.js";
import { testConfig } from "../live-doubles.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (relative: string): string => readFileSync(path.join(repo, relative), "utf8");
const readIfPresent = (relative: string): string | undefined => (existsSync(path.join(repo, relative)) ? read(relative) : undefined);

/** README.md, every Markdown file under docs/, and the toolkit README. */
function documentationFiles(): string[] {
  const docs: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(path.join(repo, dir)).sort()) {
      const relative = path.join(dir, name);
      if (statSync(path.join(repo, relative)).isDirectory()) walk(relative);
      else if (name.endsWith(".md")) docs.push(relative);
    }
  };
  walk("docs");
  return ["README.md", ...docs, "packages/toolkit/README.md"];
}

/** The live page's assets with text (`live/public/*.html`, `*.js`): `/hire` and the pages it shares a site with. */
function pageAssets(): string[] {
  return readdirSync(path.join(repo, "live", "public"))
    .filter((name) => /\.(html|js)$/.test(name))
    .sort()
    .map((name) => path.join("live", "public", name));
}

/** The exported `/hire` texts: the disclosures, the mode label and the non-claims of every hire view. */
const hireTexts = (): [string, string][] => [
  ...Object.entries(HIRE_DISCLOSURES).map(([key, value]): [string, string] => [`HIRE_DISCLOSURES.${key}`, value]),
  ["HIRE_EXECUTION_MODE.label", HIRE_EXECUTION_MODE.label],
  ...HIRE_NON_CLAIMS.map((value, index): [string, string] => [`HIRE_NON_CLAIMS[${index}]`, value]),
];

describe("/hire: the mode disclosure and the mode label (C-3, D-4, Z-12; design 8.4 as amended 2026-12-06)", () => {
  it("the mode disclosure is design 8.4's text, with {BODY} the release state's sentence", () => {
    expect(HIRE_DISCLOSURES.mode).toBe(
      "This page's sponsored requester uses witness-executor mode: SubEtha's executor runs the TLS client. " +
        "The toolkit also has a requester-executor mode, where your own machine runs it; that mode is not yet in a released toolkit or enabled on the public witness. " +
        `${bodyPrivacySentence(BODY_PRIVACY_STATE)} ` +
        "On this page that would change nothing: SubEtha is the requester here and operates the demonstration workers, which receive the response.",
    );
  });

  it("the Verifier disclosure ends with the release state's body-privacy sentence, on the API and on the page", () => {
    expect(HIRE_DISCLOSURES.verifierSees).toBe(`The Verifier sees the full GET request, including its payment header, and the status line and receipt header. ${bodyPrivacySentence(BODY_PRIVACY_STATE)}`);
    expect(read("live/public/hire.html")).toContain(`the status line and receipt header. ${bodyPrivacySentence(BODY_PRIVACY_STATE)}</p>`);
  });

  it("the disclosure keys are the earlier ones plus mode", () => {
    expect(Object.keys(HIRE_DISCLOSURES)).toEqual(["sponsoredRequester", "commonOperator", "workerKind", "executorSeesPlaintext", "verifierSees", "trust", "ensSignature", "answer", "noRefund", "plaintextHandling", "mode"]);
  });

  it("every hire is labelled witness-executor, in the JSON view and in the no-JavaScript view", () => {
    expect(HIRE_EXECUTION_MODE.mode).toBe("witness-executor");
    expect(HIRE_EXECUTION_MODE.label).toContain("witness-executor");
    const html = hireNoscript({ id: "h-1", state: "done", name: "research.subetha-agents.eth", hire: {} });
    expect(html).toContain("<strong>Execution mode:</strong>");
    expect(html).toContain(HIRE_EXECUTION_MODE.label.replace(/'/g, "&#39;"));
  });

  it("the page shows the mode disclosure and each hire's mode label, and stays on test USDC (Z-12)", () => {
    const html = read("live/public/hire.html");
    const js = read("live/public/hire.js");
    expect(html).toContain('id="mode-disclosure"');
    expect(html).toContain("Execution mode: witness-executor.");
    expect(js).toContain('$("mode-disclosure").textContent = data.disclosures.mode');
    expect(js).toContain("view.executionMode.label");
    expect(html).toContain("test USDC");
    for (const text of [html, js, ...hireTexts().map(([, value]) => value)]) expect(text).not.toMatch(/zUSDC/i);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Normalization (see the header for what is and is not covered).
// ---------------------------------------------------------------------------------------------------------------

/** Unicode spaces to a space; zero-width characters and soft hyphens removed. */
const fold = (text: string): string => text.replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "").replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ");
const collapse = (text: string): string => fold(text).replace(/\s+/g, " ").trim();

const NAMED: Readonly<{ [name: string]: string }> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", shy: "\u00AD", zwj: "", zwnj: "",
  ndash: "–", mdash: "—", hellip: "…", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", laquo: "«", raquo: "»", middot: "·",
};
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, entity: string) => {
    if (entity.startsWith("#")) {
      const code = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    return NAMED[entity.toLowerCase()] ?? whole;
  });
}

/** Markdown inline formatting removed: images and links to their text, inline HTML, emphasis, strikethrough, code. */
function inlineMarkdown(text: string): string {
  return decodeEntities(
    text
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
      .replace(/<[^>]*>/g, "")
      .replace(/[*~`]/g, "")
      // The underscore is not a neighbour that keeps an underscore: strong `__x__` loses both (it left "x_" before), as
      // in `scripts/sync-body-privacy-texts.mjs` (`normalizeBlock`). An underscore inside a word (`snake_case`) stays.
      .replace(/(^|[^\p{L}\p{N}_])_+|_+(?=[^\p{L}\p{N}_]|$)/gu, "$1"),
  );
}

type LineKind = "text" | "fence" | "code" | "comment";
interface MarkdownLine {
  readonly kind: LineKind;
  /** The line as written. */
  readonly raw: string;
  /** What a reader sees of a "text" line: the line without the parts inside HTML comments ("" for other kinds). */
  readonly visible: string;
}

/**
 * Markdown lines classified by one line-by-line state machine (CommonMark fences and HTML comments), used by the
 * scanner only (to find code lines; it is conservative there, as code and comment lines are scanned too). The record
 * parser does not interpret Markdown: its formats are closed (see the header). A fence opens with at least three backticks or tildes, indented by at most
 * three spaces (a backtick fence's info string has no backtick); it is closed only by a line of the SAME character, at
 * least as long, indented at most three spaces, with nothing else but whitespace; an unclosed fence runs to the end.
 * ORDER: whichever construct opens first wins. Inside a fence everything up to the closing fence is code (a comment
 * opener there is literal). Inside an HTML comment everything up to the first `-->` is comment (fence lines there are
 * literal); an unclosed `<!--` hides everything after it.
 */
function markdownLines(text: string): MarkdownLine[] {
  const lines: MarkdownLine[] = [];
  let fence: { readonly char: string; readonly length: number } | undefined;
  let comment = false;
  for (const raw of text.split(/\r?\n/)) {
    if (fence !== undefined) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(raw);
      if (close !== null && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
        fence = undefined;
        lines.push({ kind: "fence", raw, visible: "" });
      } else lines.push({ kind: "code", raw, visible: "" });
      continue;
    }
    if (!comment) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
      if (open !== null && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
        fence = { char: open[1]![0]!, length: open[1]!.length };
        lines.push({ kind: "fence", raw, visible: "" });
        continue;
      }
    }
    let rest = raw;
    let visible = "";
    while (rest !== "") {
      if (comment) {
        const end = rest.indexOf("-->");
        if (end < 0) {
          rest = "";
          break;
        }
        rest = rest.slice(end + 3);
        comment = false;
        continue;
      }
      const start = rest.indexOf("<!--");
      if (start < 0) {
        visible += rest;
        rest = "";
        break;
      }
      visible += rest.slice(0, start);
      rest = rest.slice(start + 4);
      comment = true;
    }
    lines.push({ kind: visible !== raw && visible.trim() === "" ? "comment" : "text", raw, visible: visible === raw || visible.trim() !== "" ? visible : "" });
  }
  return lines;
}

function markdownUnits(text: string): string[] {
  const units: string[] = [];
  let current: { text: string; quote: boolean } | undefined;
  const flush = (): void => {
    if (current !== undefined) units.push(inlineMarkdown(current.text));
    current = undefined;
  };
  // The scanner is conservative: code lines and comment lines are scanned too, each as a unit of its own.
  for (const { kind, raw } of markdownLines(text)) {
    if (kind === "fence") {
      flush();
      continue;
    }
    if (kind === "code" || kind === "comment") {
      flush();
      if (raw.trim() !== "") units.push(raw);
      continue;
    }
    let line = raw.trim();
    const quote = line.startsWith(">");
    if (quote) line = line.replace(/^(>\s?)+/, "").trim();
    if (line === "") {
      flush();
      continue;
    }
    if (/^(\||#)/.test(line)) {
      flush();
      units.push(inlineMarkdown(line));
      continue;
    }
    const item = /^([-*+]|\d+\.)\s+/.exec(line);
    if (item !== null) {
      flush();
      current = { text: line.slice(item[0].length), quote };
      continue;
    }
    if (current !== undefined && current.quote === quote) {
      current.text += ` ${line}`;
      continue;
    }
    flush();
    current = { text: line, quote };
  }
  flush();
  return units;
}

const BLOCK = /<\/?(p|div|section|header|footer|main|article|nav|aside|li|ul|ol|h[1-6]|title|head|body|html|td|th|tr|table|thead|tbody|dt|dd|dl|blockquote|details|summary|form|fieldset|legend|label|br|hr|noscript|figure|figcaption|pre|button|option|select)\b[^>]*>/gi;
const TEXT_ATTRIBUTE = /\b(?:content|alt|title|aria-label|placeholder)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>=`]+))/gi;

function htmlUnits(html: string): string[] {
  const text = html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ");
  const attributes = [...text.matchAll(TEXT_ATTRIBUTE)].map((match) => decodeEntities(match[1] ?? match[2] ?? match[3] ?? ""));
  const blocks = decodeEntities(text.replace(BLOCK, "\n\n").replace(/<[^>]*>/g, "")).split(/\n\s*\n/);
  return [...blocks, ...attributes];
}

const withoutJsComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

/** One escape sequence at `source[j] === "\\"`: [decoded text, index after it]. */
function jsEscape(source: string, j: number): [string, number] {
  const next = source[j + 1] ?? "";
  if ("nrtvfb".includes(next)) return [" ", j + 2];
  if (next === "\n") return ["", j + 2];
  if (next === "x") return [String.fromCharCode(parseInt(source.slice(j + 2, j + 4), 16) || 0), j + 4];
  if (next === "u" && source[j + 2] === "{") {
    const end = source.indexOf("}", j + 3);
    try {
      return [String.fromCodePoint(parseInt(source.slice(j + 3, end), 16)), end + 1];
    } catch {
      return ["", end + 1];
    }
  }
  if (next === "u") return [String.fromCharCode(parseInt(source.slice(j + 2, j + 6), 16) || 0), j + 6];
  return [next, j + 2];
}

interface JsLiteral {
  text: string;
  /** Directly inside an array that is the value of a `nonClaims` key. */
  readonly nonClaims: boolean;
}

/** JS/TS string literals (escapes decoded; `+`-joined literals as one; template substitutions as a space). */
function jsLiterals(source: string): JsLiteral[] {
  const literals: JsLiteral[] = [];
  const brackets: ("nonClaims" | "other")[] = [];
  let last: { value: string; end: number } | undefined;
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (c === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      i = end < 0 ? source.length : end;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    if (c === "[") {
      const key = last !== undefined && last.value === "nonClaims" && /^\s*:\s*$/.test(withoutJsComments(source.slice(last.end, i)));
      brackets.push(key ? "nonClaims" : "other");
      i++;
      continue;
    }
    if (c === "]") {
      brackets.pop();
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const parts: string[] = [];
      let value = "";
      let j = i + 1;
      while (j < source.length && source[j] !== c) {
        if (source[j] === "\\") {
          const [decoded, after] = jsEscape(source, j);
          value += decoded;
          j = after;
          continue;
        }
        if (c === "`" && source[j] === "$" && source[j + 1] === "{") {
          parts.push(value);
          value = "";
          let depth = 1;
          j += 2;
          while (j < source.length && depth > 0) {
            if (source[j] === "{") depth++;
            else if (source[j] === "}") depth--;
            j++;
          }
          continue;
        }
        value += source[j];
        j++;
      }
      parts.push(value);
      const text = parts.join(" ");
      const joined = last !== undefined && /^\s*\+\s*$/.test(withoutJsComments(source.slice(last.end, i)));
      if (joined && literals.length > 0) literals[literals.length - 1]!.text += text;
      else literals.push({ text, nonClaims: brackets[brackets.length - 1] === "nonClaims" });
      last = { value: text, end: j + 1 };
      i = j + 1;
      continue;
    }
    i++;
  }
  return literals;
}

/** Sentences: split after . ! ? followed by space and a capital, a quote or a bracket. */
const sentences = (unit: string): string[] =>
  collapse(unit)
    .split(/(?<=[.!?])\s+(?=[A-Z"“(\[])/)
    .map(collapse)
    .filter((sentence) => sentence !== "");

interface Unit {
  /** The file or export, with `#nonClaims` for an element of a `nonClaims` array of a JS asset. */
  readonly surface: string;
  readonly sentence: string;
}

function unitsOf(name: string, text: string): Unit[] {
  if (name.endsWith(".js") || name.endsWith(".ts")) return jsLiterals(text).flatMap((literal) => sentences(literal.text).map((sentence) => ({ surface: literal.nonClaims ? `${name}#nonClaims` : name, sentence })));
  const units = name.endsWith(".md") ? markdownUnits(text) : name.endsWith(".html") ? htmlUnits(text) : [text];
  return units.flatMap(sentences).map((sentence) => ({ surface: name, sentence }));
}

/**
 * `/llms.txt` as a service with `/hire` (and its nested option) serves it: covered by the body-privacy check only
 * (worker-executor task WD1; the forbidden-phrase scan keeps its surfaces).
 */
const llmsText = (): string =>
  llmsTxt(testConfig(path.join(repo, "no-data-dir")), "https://demo.example.org", undefined, true, {
    defaultName: "research.subetha-agents.eth",
    maxApis: 2,
    maxCalls: 3,
    totalMaxAtomic: "30000",
    directoryParent: "subetha-agents.eth",
    ensAddressCommand: "cast call …",
    ensViemCommand: "node -e …",
    nested: { rootNames: ["research.subetha-agents.eth"], childNames: ["worker-01.subetha-agents.eth"] },
  });
const llmsUnits = (): Unit[] => unitsOf("llms.txt", llmsText());

/** Every scanned sentence of the documentation, the page assets and the exported `/hire` texts. */
function allUnits(): Unit[] {
  return [
    ...documentationFiles().flatMap((file) => unitsOf(file, read(file))),
    ...pageAssets().flatMap((file) => unitsOf(file, read(file))),
    ...hireTexts().flatMap(([name, value]) => unitsOf(name, value)),
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// Forbidden phrases (D-3, design 8.5, 14.6). No heuristic exemptions: a sentence containing a phrase is a hit unless it
// is EXACTLY an entry of ALLOWED on one of the entry's surfaces. A changed sentence must be reviewed and listed again.
// ---------------------------------------------------------------------------------------------------------------

/** D-3's phrases, and 14.6's additions. Case-insensitive; a space matches any run of whitespace. */
const FORBIDDEN: readonly string[] = [
  "private from SubEtha",
  "SubEtha sees nothing",
  "SubEtha never sees the response",
  "only you and the provider see the response",
  "no plaintext on the witness host",
  "trustless",
  "portable proof",
  "zero-trust",
  "payment header never leaves your machine",
  "anonymous",
  "end-to-end encrypted",
  "exactly once",
  "exactly-once",
  "untraceable",
  "private payment",
];

/** Body-privacy statements the release's state does not allow (only "demonstrated" allows the first group). */
const BODY_UNLESS_DEMONSTRATED: readonly string[] = ["does not disclose the response body", "not disclosed to SubEtha", "not disclosed to the Verifier", "does not see the response body", "not the response body"];
const BODY_NEVER: readonly string[] = ["cannot see the response", "never sees the response", "SubEtha does not see the response"];

const phraseRegex = (phrase: string): RegExp => new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+"), "i");

/**
 * The exact sentences allowed to contain a forbidden phrase, each scoped to the surfaces where it stands and with its
 * reason. Every entry is scoped, also the self-contained D-2 negations ("…, not a portable or trustless proof."), so a
 * copy of an allowed sentence anywhere else is a hit and is reviewed again. The non-claim fragments ("that …") are
 * allowed only as elements of the exported non-claims and of the recorded verdicts' `nonClaims` arrays.
 */
const ALLOWED: readonly { readonly sentence: string; readonly surfaces: RegExp; readonly reason: string }[] = [
  {
    sentence: "SubEtha is the only witness, so a verified call is a statement to someone who trusts SubEtha, not a trustless or portable proof.",
    surfaces: /^README\.md$/,
    reason: "self-contained negation: D-2's required statement",
  },
  { sentence: "Not a portable or trustless proof.", surfaces: /^docs\/PROOF-SCOPE\.md$/, reason: "self-contained negation, in the 'It does not prove' list: D-2" },
  {
    sentence: "Limits of this topology, in short: the record is a statement to a requester who trusts SubEtha as the witness (and, in proxy mode, its provider-facing network path), not a portable or trustless proof.",
    surfaces: /^docs\/ARCHITECTURE\.md$/,
    reason: "self-contained negation: D-2",
  },
  {
    sentence: "anything to someone who does not trust SubEtha: the witness and, in proxy mode, its provider-facing network path are trusted; this is not a portable or trustless proof;",
    surfaces: /^docs\/SUBMISSION\.md$/,
    reason: "item of the 'It does not prove' list; the phrase is negated within it: D-2",
  },
  { sentence: "Verification is a statement to someone who trusts SubEtha, not a portable or trustless proof.", surfaces: /^packages\/toolkit\/README\.md$/, reason: "self-contained negation: D-2" },
  { sentence: "It is a statement to a requester who trusts SubEtha, not a trustless proof.", surfaces: /^live\/public\/hire\.html$/, reason: "self-contained negation: D-2" },
  { sentence: "It is a statement to a requester who trusts SubEtha, not a portable or trustless proof.", surfaces: /^HIRE_DISCLOSURES\.trust$/, reason: "self-contained negation: D-2" },
  {
    sentence: "that the upstream executed exactly once",
    surfaces: /^(HIRE_NON_CLAIMS\[\d+\]|live\/public\/showcase-data\.js#nonClaims)$/,
    reason: "non-claim fragment (NON_CLAIMS): allowed only as an element of a non-claims list",
  },
  {
    sentence:
      "that the request or the response stayed private from SubEtha: SubEtha's executor runs the TLS client and sees both in plaintext (removing that plaintext after each execution is an operational control, not a cryptographic guarantee)",
    surfaces: /^HIRE_NON_CLAIMS\[\d+\]$/,
    reason: "non-claim fragment (WITNESS_NON_CLAIMS[0]): allowed only as an element of HIRE_NON_CLAIMS",
  },
  {
    sentence:
      "anything to a party who does not trust SubEtha as the witness and, in proxy mode, its provider-facing network path: the verification is a statement to a requester who trusts SubEtha, not a portable or trustless proof",
    surfaces: /^HIRE_NON_CLAIMS\[\d+\]$/,
    reason: "non-claim fragment (WITNESS_NON_CLAIMS[2]): allowed only as an element of HIRE_NON_CLAIMS",
  },
];

/**
 * Known open items — RELEASE BLOCKERS, not exemptions: exact strings of another task's source that still state body
 * privacy unconditionally. Exempt only from the body-privacy check of the surfaces named, and only while the string is
 * still in its source file; the test fails as soon as it disappears there, so the entry must then be removed.
 */
// None open. The last one, `WITNESS_NON_CLAIMS[1]` in `packages/protocol/src/types.ts` (reaching `/hire` through
// `HIRE_NON_CLAIMS`), now follows the body-privacy state (`witnessVerifierNonClaim`); its unconditional wording is
// kept below as a fixture (`UNCONDITIONAL_WITNESS_LINE`) that must be a hit on that surface unless demonstrated.
const RELEASE_BLOCKERS: readonly { readonly text: string; readonly source: string; readonly surface: RegExp; readonly owner: string }[] = [];

/** `WITNESS_NON_CLAIMS[1]` as it was written before it followed the state: allowed only in the demonstrated state. */
const UNCONDITIONAL_WITNESS_LINE =
  "that the Verifier saw nothing of the call: it sees the full request, including its payment header, and the status line and receipt header; it does not see the response body through the protocol";

interface Hit {
  readonly surface: string;
  readonly phrase: string;
  readonly sentence: string;
}

const allowed = (unit: Unit): boolean => ALLOWED.some((entry) => entry.sentence === unit.sentence && entry.surfaces.test(unit.surface));

function forbiddenHits(units: readonly Unit[]): Hit[] {
  return units.flatMap((unit) => (allowed(unit) ? [] : FORBIDDEN.filter((phrase) => phraseRegex(phrase).test(unit.sentence)).map((phrase) => ({ surface: unit.surface, phrase, sentence: unit.sentence }))));
}

function bodyHits(units: readonly Unit[]): Hit[] {
  const phrases = BODY_PRIVACY_STATE === "demonstrated" ? BODY_NEVER : [...BODY_UNLESS_DEMONSTRATED, ...BODY_NEVER];
  return units.flatMap((unit) =>
    RELEASE_BLOCKERS.some((blocker) => blocker.text === unit.sentence && blocker.surface.test(unit.surface)) ? [] : phrases.filter((phrase) => phraseRegex(phrase).test(unit.sentence)).map((phrase) => ({ surface: unit.surface, phrase, sentence: unit.sentence })),
  );
}

describe("the scanner", () => {
  const hitsIn = (name: string, text: string): number => forbiddenHits(unitsOf(name, text)).length;

  it("flags affirmative claims, whatever quotes, negations elsewhere or lists surround them", () => {
    expect(hitsIn("x.md", 'Our guarantee is "SubEtha sees nothing".')).toBe(1);
    expect(hitsIn("x.md", "No setup is required and this is a trustless proof.")).toBe(1);
    expect(hitsIn("x.md", "It does not prove:\n\n- Refunds. This is a trustless proof.")).toBe(1);
    expect(hitsIn("x.md", "This is a portable\nproof.")).toBe(1);
    expect(hitsIn("x.md", 'This is not merely "SubEtha sees nothing"; it is stronger.')).toBe(1);
    expect(hitsIn("x.md", "> This is a portable\n> proof.")).toBe(1);
    expect(hitsIn("x.md", "This is not a trustless proof.")).toBe(1); // not allow-listed: a hit, by design
    expect(hitsIn("x.md", "The payment is anonymous and\nuntraceable.")).toBe(2);
    expect(hitsIn("x.md", "It does not prove:\n\n- **Exactly-once**: one session per purchase.")).toBe(1);
  });

  it("normalizes rendered Markdown before matching (review round 3)", () => {
    expect(hitsIn("x.md", "This is a **portable** proof.")).toBe(1);
    expect(hitsIn("x.md", "This is a _portable_ `proof`.")).toBe(1);
    expect(hitsIn("x.md", "This is a [portable](https://example.org) proof.")).toBe(1);
    expect(hitsIn("x.md", "See ![a trustless proof](image.png).")).toBe(1);
    expect(hitsIn("x.md", "This is a ~~cheap~~ <em>portable</em> proof.")).toBe(1);
    expect(hitsIn("x.md", "This is a portable&nbsp;proof.")).toBe(1);
  });

  it("strong emphasis with two underscores loses both; an underscore inside a word stays (WD1's open item)", () => {
    expect(inlineMarkdown("a __strong__ word, _em_, ___both___ and snake_case")).toBe("a strong word, em, both and snake_case");
    expect(hitsIn("x.md", "This is a __portable__ proof.")).toBe(1);
    expect(hitsIn("x.md", "This is a __portable__\nproof.")).toBe(1);
  });

  it("normalizes HTML text, entities and attributes before matching (review round 3)", () => {
    expect(hitsIn("x.html", "<p>This is a portable\nproof.</p>")).toBe(1);
    expect(hitsIn("x.html", "<p>A portable&#32;proof.</p>")).toBe(1);
    expect(hitsIn("x.html", "<p>A portable&#x20;proof.</p>")).toBe(1);
    expect(hitsIn("x.html", "<p>A trust<b></b>less proof.</p>")).toBe(1);
    expect(hitsIn("x.html", "<img alt='A trustless proof'>")).toBe(1);
    expect(hitsIn("x.html", '<img alt="A portable&nbsp;proof">')).toBe(1);
    expect(hitsIn("x.html", "<img alt=trustless>")).toBe(1);
    expect(hitsIn("x.html", '<meta name="description" content="A trustless proof of calls.">')).toBe(1);
    expect(hitsIn("x.html", "<!-- a trustless comment is not shown --><p>Fine.</p>")).toBe(0);
  });

  it("normalizes JS string literals before matching (review round 3)", () => {
    expect(hitsIn("x.js", 'var text = "This is a portable " + "proof.";')).toBe(1);
    expect(hitsIn("x.js", 'var text = "portable " + /* translation */ "proof";')).toBe(1);
    expect(hitsIn("x.js", 'var text = "portable " + // next\n "proof";')).toBe(1);
    expect(hitsIn("x.js", 'var text = "portable\\tproof";')).toBe(1);
    expect(hitsIn("x.js", 'var text = "portable\\x20proof";')).toBe(1);
    expect(hitsIn("x.js", 'var text = "portable\\u0020proof";')).toBe(1);
    expect(hitsIn("x.js", 'var text = "trust\\u{6C}ess";')).toBe(1);
    expect(hitsIn("x.js", "var text = `a portable proof`;")).toBe(1);
    expect(hitsIn("x.js", "var text = `${name} is a portable ${'x'}proof`;")).toBe(1);
    expect(hitsIn("x.js", "// a trustless comment is not shown\nvar ok = 1;")).toBe(0);
  });

  it("folds Unicode spaces, zero-width characters and soft hyphens; matches case-insensitively", () => {
    expect(hitsIn("x.md", "A portable\u00A0proof.")).toBe(1);
    expect(hitsIn("x.md", "A portable\u2009proof.")).toBe(1);
    expect(hitsIn("x.md", "A trust\u200Bless proof.")).toBe(1);
    expect(hitsIn("x.md", "A trust\u00ADless proof.")).toBe(1);
    expect(hitsIn("x.md", "A TRUSTLESS proof.")).toBe(1);
  });

  it("an allow-listed sentence is allowed only exactly and only on its surfaces", () => {
    for (const entry of ALLOWED) {
      expect(forbiddenHits([{ surface: "elsewhere.md", sentence: entry.sentence }]).length, entry.sentence).toBeGreaterThan(0);
      const surface = allUnits().find((unit) => unit.sentence === entry.sentence && entry.surfaces.test(unit.surface))?.surface ?? "";
      expect(forbiddenHits([{ surface, sentence: entry.sentence }])).toEqual([]);
      expect(forbiddenHits([{ surface, sentence: entry.sentence.replace(/[.;,]?$/, "; and it is a trustless proof.") }]).length).toBeGreaterThan(0);
      expect(forbiddenHits([{ surface, sentence: `${entry.sentence} It is a trustless proof.` }]).length).toBeGreaterThan(0);
    }
  });

  it("a non-claim fragment is a hit outside a non-claims list (review round 3)", () => {
    expect(hitsIn("x.md", "We guarantee:\n\n- that the upstream executed exactly once")).toBe(1);
    expect(hitsIn("live/public/showcase-data.js", 'var promises = ["that the upstream executed exactly once"];')).toBe(1);
    expect(hitsIn("live/public/showcase-data.js", 'var guarantee = { "claims": ["that the upstream executed exactly once"] };')).toBe(1);
    expect(hitsIn("live/public/showcase-data.js", 'var record = { "nonClaims": ["that the upstream executed exactly once"] };')).toBe(0);
    expect(hitsIn("live/public/other.js", 'var record = { "nonClaims": ["that the upstream executed exactly once"] };')).toBe(1);
  });

  it("body-privacy statements: no allow-list, release blockers only on their named surface", () => {
    const demonstrated = BODY_PRIVACY_STATE === "demonstrated";
    expect(bodyHits(unitsOf("x.md", "It sees the request,\nnot the response body."))).toHaveLength(demonstrated ? 0 : 1);
    expect(bodyHits(unitsOf("x.md", "SubEtha does **not** see the response body.")).length).toBeGreaterThan(0);
    expect(bodyHits(unitsOf("x.md", "> SubEtha cannot see\n> the response."))).toHaveLength(1);
    // The witness line's unconditional wording is a hit everywhere, `/hire`'s non-claims included, unless demonstrated.
    for (const surface of ["README.md", "HIRE_NON_CLAIMS[0]", "HIRE_NON_CLAIMS[12]"]) expect(bodyHits([{ surface, sentence: UNCONDITIONAL_WITNESS_LINE }]), surface).toHaveLength(demonstrated ? 0 : 1);
    // The llms.txt wording before WD1 (an unconditional statement): a hit there too.
    expect(bodyHits(unitsOf("llms.txt", "What /hire does not say: the Verifier sees the full\nGET request (with its payment header) but not the response body; SubEtha operates the requester."))).toHaveLength(demonstrated ? 0 : 1);
  });
});

describe("forbidden phrases and body privacy over the documentation, the page assets and the /hire texts", () => {
  it("no sentence contains a forbidden phrase unless it is exactly allow-listed on its surface", () => {
    expect(forbiddenHits(allUnits())).toEqual([]);
  });

  it("every allow-list entry is used on one of its surfaces (no dead entries)", () => {
    const units = allUnits();
    expect(ALLOWED.filter((entry) => !units.some((unit) => unit.sentence === entry.sentence && entry.surfaces.test(unit.surface))).map((entry) => entry.sentence)).toEqual([]);
  });

  it("no body-privacy statement the release's state does not allow, except the listed release blockers", () => {
    expect(bodyHits(allUnits())).toEqual([]);
    for (const file of ["README.md", "docs/ARCHITECTURE.md", "packages/toolkit/README.md", "live/public/hire.html"]) expect(collapse(read(file))).toContain(bodyPrivacySentence(BODY_PRIVACY_STATE));
  });

  it("/llms.txt: no body-privacy statement the release's state does not allow; it carries the state's sentence", () => {
    expect(bodyHits(llmsUnits())).toEqual([]);
    expect(collapse(llmsText())).toContain(bodyPrivacySentence(BODY_PRIVACY_STATE));
  });

  it("/hire's non-claims carry the witness line of the release's state, and no unconditional body-privacy line", () => {
    const units = allUnits();
    const line = WITNESS_NON_CLAIMS[1]!;
    expect(HIRE_NON_CLAIMS).toContain(line);
    expect(units.some((unit) => /^HIRE_NON_CLAIMS\[\d+\]$/.test(unit.surface) && unit.sentence === line)).toBe(true);
    // The state's sentence, as a clause (its first letter may be lower-cased, its period dropped).
    if (BODY_PRIVACY_STATE !== "demonstrated") expect(line).toContain(bodyPrivacySentence(BODY_PRIVACY_STATE).slice(1, -1));
    expect(HIRE_NON_CLAIMS.includes(UNCONDITIONAL_WITNESS_LINE)).toBe(BODY_PRIVACY_STATE === "demonstrated");
    expect(bodyHits(units.filter((unit) => /^HIRE_NON_CLAIMS\[\d+\]$/.test(unit.surface)))).toEqual([]);
  });

  it("every release blocker is still in its source and still reaches its surface (remove the entry when it is fixed)", () => {
    const units = allUnits();
    for (const blocker of RELEASE_BLOCKERS) {
      expect(read(blocker.source), `${blocker.owner}: fixed? then remove this release-blocker entry`).toContain(blocker.text);
      expect(units.some((unit) => blocker.surface.test(unit.surface) && unit.sentence === blocker.text)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Stage lines (D-5 and O-5 as amended 2026-12-06): the stage is derived from the records; the line must be its wording.
// ---------------------------------------------------------------------------------------------------------------

type Subject = "mode" | "zusdc";
type StageId = "not_built" | "interim" | "local" | "restricted" | "available";
const STAGE_IDS: readonly StageId[] = ["not_built", "interim", "local", "restricted", "available"];
const STAGE_WORDS: Readonly<{ [subject in Subject]: Readonly<{ [stage in StageId]: string }> }> = {
  mode: {
    not_built: "not built",
    interim: "implemented; automated tests passed; acceptance A-1 pending; not enabled on the public witness",
    local: "built and locally tested; not enabled on the public witness",
    restricted: "in restricted acceptance on the public witness; not generally available",
    available: "available on the public witness",
  },
  zusdc: {
    not_built: "not built",
    interim: "implemented; automated tests passed; acceptance A-6 (a) pending; not enabled on the public witness",
    local: "built and locally tested; not enabled on the public witness",
    restricted: "in restricted acceptance on the public witness; not generally available",
    available: "available on the public witness",
  },
};
const NO_ROUTER = "local acceptance incomplete: no Router in the local run";
const NO_RELEASE = "No released toolkit has it: `@subetha/proof-of-call@0.1.2` on npm runs witness-executor mode only.";
const F1_EVIDENCE = "evidence/requester-executor-f1-a2.md";
const F2_EVIDENCE = "evidence/requester-executor-f2-availability.md";
const ZF_EVIDENCE = "evidence/zusdc-zf-a7.md";

interface Records {
  readonly tasks: string;
  readonly evidence: (relative: string) => string | undefined;
}
interface RecordedStage {
  readonly stage: StageId;
  /** A-1 only partly met and not yet completed by the paid run (the mode only). */
  readonly localIncomplete: boolean;
  /** F2 recorded (the mode only). */
  readonly released: boolean;
}

/**
 * Raw text that a record may not contain, because reading it would need Markdown interpretation: an HTML comment
 * opener or closer anywhere, or a line whose trimmed start is three or more backticks or tildes (a fence).
 */
const needsInterpretation = (text: string): boolean => text.includes("<!--") || text.includes("-->") || text.split("\n").some((line) => /^\s*(`{3,}|~{3,})/.test(line));

/**
 * The raw section 10 of the tasks document: from the line `## 10. Execution record` to the next line starting with
 * `## ` (or the end). `undefined` when there is no such line; "unsafe" when the section needs interpretation.
 */
function section10(tasksDocument: string): string | "unsafe" | undefined {
  const lines = tasksDocument.split("\n");
  const start = lines.findIndex((line) => line.replace(/\r$/, "") === "## 10. Execution record");
  if (start < 0) return undefined;
  const after = lines.slice(start + 1).findIndex((line) => line.startsWith("## "));
  const section = lines.slice(start, after < 0 ? undefined : start + 1 + after).join("\n");
  return needsInterpretation(section) ? "unsafe" : section;
}

/**
 * The [Outcome, Notes] cells of `task`'s row in a (safe) section 10: only when exactly one line of the section starts
 * a row of that task and it has exactly the six cells of the table. Anything else: no row (not recorded).
 */
function rowsOf(section: string, task: string): { verdict: string; notes: string }[] {
  const candidates = section
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.startsWith("|") && line.split("|")[1]?.trim() === task);
  if (candidates.length !== 1) return [];
  const line = candidates[0]!;
  const cells = line.split("|").map((cell) => cell.trim());
  if (!line.endsWith("|") || cells.length !== 8 || cells[0] !== "" || cells[7] !== "") return [];
  return [{ verdict: cells[5]!, notes: cells[6]! }];
}

const approved = (section: string, task: string): boolean => rowsOf(section, task).some((row) => row.verdict === "APPROVE");

/** The notes cell's result token: backticked, at the very start; no other result identifier and no "Template". */
function noteToken(notes: string): string | undefined {
  const match = /^`([^`]+)`/.exec(notes);
  if (match === null || /template/i.test(notes)) return undefined;
  if (/\b(RT|A)-\d/.test(notes.slice(match[0].length))) return undefined;
  return match[1];
}

/** The one result an APPROVE row of `task` records, if it is one of `allowed`. */
function recordedResult(tasks: string, task: string, allowedTokens: readonly string[]): string | undefined {
  const tokens = new Set(rowsOf(tasks, task).filter((row) => row.verdict === "APPROVE").map((row) => noteToken(row.notes)));
  if (tokens.size !== 1) return undefined;
  const token = [...tokens][0];
  return token !== undefined && allowedTokens.includes(token) ? token : undefined;
}

/**
 * On the RAW file, fail-closed: no comment marker and no fence line anywhere; exactly one line (a trailing CR
 * removed, nothing else trimmed) equal to `Recorded outcome: <id>: PASSED`; and `Recorded outcome: <id>:` occurs
 * exactly once in the whole file.
 */
function evidencePassed(text: string | undefined, id: string): boolean {
  if (text === undefined || needsInterpretation(text)) return false;
  const exact = text.split("\n").filter((line) => line.replace(/\r$/, "") === `Recorded outcome: ${id}: PASSED`);
  return exact.length === 1 && text.split(`Recorded outcome: ${id}:`).length === 2;
}

/** The one stage the records show, or why the records cannot be read or contradict each other. */
function recordedStage(subject: Subject, records: Records): RecordedStage | { readonly inconsistent: string } {
  const section = section10(records.tasks);
  if (section === undefined) return { inconsistent: "the tasks document has no line '## 10. Execution record'" };
  if (section === "unsafe") return { inconsistent: "section 10 contains an HTML comment marker or a fence line: no row of it counts" };
  const tasks = section;
  const { evidence } = records;
  if (subject === "mode") {
    const code = ["B1", "B2", "C1", "C2", "C3"].every((task) => approved(tasks, task));
    const a1 = recordedResult(tasks, "E2", ["RT-14: passed", "RT-14: partly met (no Router)"]);
    const activated = evidencePassed(evidence(F1_EVIDENCE), "A-2-ACTIVATED");
    const paid = recordedResult(tasks, "F1", ["A-2: passed"]) !== undefined && evidencePassed(evidence(F1_EVIDENCE), "A-2");
    const released = approved(tasks, "F2") && evidencePassed(evidence(F2_EVIDENCE), "F2");
    if (a1 !== undefined && !code) return { inconsistent: "A-1 recorded before the mode's code is approved" };
    if (activated && a1 === undefined) return { inconsistent: "restricted acceptance activated before A-1 is recorded" };
    if (paid && !activated) return { inconsistent: "a paid run A-2 recorded without the restricted activation" };
    if (released && !paid) return { inconsistent: "F2 recorded without a passed A-2" };
    const stage: StageId = released ? "available" : activated ? "restricted" : a1 !== undefined ? "local" : code ? "interim" : "not_built";
    return { stage, localIncomplete: a1 === "RT-14: partly met (no Router)" && !paid, released };
  }
  const code = ["CZ1", "CZ2"].every((task) => approved(tasks, task));
  const a6 = recordedResult(tasks, "E3", ["A-6 (a): passed"]) !== undefined;
  const zf = evidence(ZF_EVIDENCE);
  const activated = evidencePassed(zf, "A-7-ACTIVATED");
  const paid = recordedResult(tasks, "ZF", ["A-7: passed"]) !== undefined && evidencePassed(zf, "A-7");
  const available = evidencePassed(zf, "A-7-AVAILABLE");
  if (a6 && !code) return { inconsistent: "A-6 (a) recorded before zUSDC's code is approved" };
  if (activated && !a6) return { inconsistent: "zUSDC restricted acceptance activated before A-6 (a) is recorded" };
  if (paid && !activated) return { inconsistent: "a paid run A-7 recorded without the restricted activation" };
  if (available && !paid) return { inconsistent: "zUSDC availability recorded without a passed A-7" };
  const stage: StageId = available ? "available" : activated ? "restricted" : a6 ? "local" : code ? "interim" : "not_built";
  return { stage, localIncomplete: false, released: false };
}

/** The exact text after `**Stage, <subject>:** ` for a recorded stage. */
function expectedStageLine(subject: Subject, recorded: RecordedStage): string {
  const words = STAGE_WORDS[subject][recorded.stage];
  const qualifier = subject === "mode" && recorded.localIncomplete && (recorded.stage === "local" || recorded.stage === "restricted") ? ` (${NO_ROUTER})` : "";
  const release = subject === "mode" && !recorded.released ? ` ${NO_RELEASE}` : "";
  return `${words}${qualifier}.${release}`;
}

/** Problems of a stage line against the records (empty: the line is exactly the recorded stage's wording). */
function stageProblems(subject: Subject, line: string, records: Records): string[] {
  const recorded = recordedStage(subject, records);
  if ("inconsistent" in recorded) return [`the records contradict each other: ${recorded.inconsistent}`];
  const expected = expectedStageLine(subject, recorded);
  return line === expected ? [] : [`the records show "${expected}", the line says "${line}"`];
}

const SUBJECT_LABEL: Readonly<{ [subject in Subject]: string }> = { mode: "requester-executor mode", zusdc: "zUSDC inbound" };

function stageLine(file: string, subject: Subject): string {
  const prefix = `**Stage, ${SUBJECT_LABEL[subject]}:** `;
  const lines = read(file)
    .split("\n")
    .filter((line) => line.startsWith(prefix));
  expect(lines, `${file}: exactly one stage line for ${SUBJECT_LABEL[subject]}`).toHaveLength(1);
  return lines[0]!.slice(prefix.length);
}

describe("the stage derivation, on fixture records", () => {
  const header = "## 10. Execution record\n\n| Task | Branch | Commit | Review rounds | Outcome | Notes |\n|---|---|---|---|---|---|\n";
  const row = (task: string, verdict: string, notes = ""): string => `| ${task} | b | c | 1 | ${verdict} | ${notes} |\n`;
  const records = (rows: string, files: Readonly<{ [file: string]: string }> = {}): Records => ({ tasks: `${header}${rows}\n## 11. Next\n`, evidence: (relative) => files[relative] });
  const modeCode = ["B1", "B2", "C1", "C2", "C3"].map((task) => row(task, "APPROVE")).join("");
  const e2 = (token: string): string => row("E2", "APPROVE", `\`${token}\``);
  const activation = { [F1_EVIDENCE]: "# F1\n\nRecorded outcome: A-2-ACTIVATED: PASSED\n" };
  const paidRun = { [F1_EVIDENCE]: "Recorded outcome: A-2-ACTIVATED: PASSED\nRecorded outcome: A-2: PASSED\n" };
  const f1 = row("F1", "APPROVE", "`A-2: passed` restricted run on the host");

  /** Every wording a line could have: all stages, with and without the qualifier and the release sentence. */
  const candidates = (subject: Subject): string[] =>
    STAGE_IDS.flatMap((stage) => [false, true].flatMap((localIncomplete) => [false, true].map((released) => expectedStageLine(subject, { stage, localIncomplete, released }))));

  /** The records give `stage`, and of all candidate lines only its exact wording passes. */
  const expectOnly = (subject: Subject, given: Records, stage: StageId, localIncomplete = false, released = false): void => {
    expect(recordedStage(subject, given)).toEqual({ stage, localIncomplete, released });
    const expected = expectedStageLine(subject, { stage, localIncomplete, released });
    for (const line of new Set(candidates(subject))) expect(stageProblems(subject, line, given).length === 0, line).toBe(line === expected);
  };

  it("the mode: every stage is reachable, and every other line is stale", () => {
    expectOnly("mode", records(""), "not_built");
    expectOnly("mode", records(row("B1", "APPROVE")), "not_built");
    expectOnly("mode", records(modeCode), "interim");
    expectOnly("mode", records(modeCode + e2("RT-14: passed")), "local");
    expectOnly("mode", records(modeCode + e2("RT-14: partly met (no Router)")), "local", true);
    expectOnly("mode", records(modeCode + e2("RT-14: passed"), activation), "restricted");
    expectOnly("mode", records(modeCode + e2("RT-14: partly met (no Router)"), activation), "restricted", true);
    expectOnly("mode", records(modeCode + e2("RT-14: partly met (no Router)") + f1, paidRun), "restricted");
    expectOnly("mode", records(modeCode + e2("RT-14: passed") + f1 + row("F2", "APPROVE"), { ...paidRun, [F2_EVIDENCE]: "Recorded outcome: F2: PASSED" }), "available", false, true);
  });

  it("a restricted deployment awaiting its first paid run is restricted; a failed or partial paid run keeps it there", () => {
    expectOnly("mode", records(modeCode + e2("RT-14: passed") + row("F1", "", "`A-2: passed`"), paidRun), "restricted");
    expectOnly("mode", records(modeCode + e2("RT-14: passed") + f1, { [F1_EVIDENCE]: "Recorded outcome: A-2-ACTIVATED: PASSED\nRecorded outcome: A-2: FAILED" }), "restricted");
    expectOnly("mode", records(modeCode + e2("RT-14: passed") + f1, { [F1_EVIDENCE]: "Recorded outcome: A-2-ACTIVATED: PASSED\nRecorded outcome: A-2: PARTLY MET" }), "restricted");
  });

  it("rows that do not record a result exactly do not count", () => {
    for (const notes of [
      "`RT-14: passed / partly met (no Router)`",
      "Template: RT-14: passed / partly met (no Router); not yet run",
      "`RT-14: passed` (Template)",
      "see below; `RT-14: passed`",
      "`RT-14: passed` and `RT-14: partly met (no Router)`",
      "`RT-14: passed` RT-14: partly met (no Router)",
      "`RT-14: passed`, see A-1 in the evidence",
      "RT-14: passed",
      "`RT-14: passed `",
    ])
      expectOnly("mode", records(modeCode + row("E2", "APPROVE", notes)), "interim");
    for (const verdict of ["", "REQUEST_CHANGES", "APPROVE (round 2)", "approve"]) expectOnly("mode", records(modeCode + row("E2", verdict, "`RT-14: passed`")), "interim");
    // The exact six-cell shape: an extra cell (here a template cell) or a missing one is not a row of the record.
    expectOnly("mode", records(`${modeCode}| E2 | b | c | 1 | APPROVE | \`RT-14: passed\` | Template: not run |\n`), "interim");
    expectOnly("mode", records(`${modeCode}| E2 | b | c | APPROVE | \`RT-14: passed\` |\n`), "interim");
    expectOnly("mode", records(`${modeCode}| E2 | b | c | 1 | APPROVE | \`RT-14: passed\`\n`), "interim");
    expectOnly("mode", records(modeCode + e2("RT-14: passed") + e2("RT-14: partly met (no Router)")), "interim");
    expectOnly("mode", records(modeCode.replace("| C3 | b | c | 1 | APPROVE |", "| C3 | b | c | 1 | REQUEST_CHANGES |")), "not_built");
  });

  it("evidence lines that do not say PASSED exactly, once, outside comments and code blocks, do not count", () => {
    for (const text of [
      "",
      "Recorded outcome: A-2-ACTIVATED: FAILED",
      "Recorded outcome: A-2-ACTIVATED: PASSED\nRecorded outcome: A-2-ACTIVATED: FAILED",
      "We expect Recorded outcome: A-2-ACTIVATED: PASSED soon",
      " Recorded outcome: A-2-ACTIVATED: PASSED",
      "Recorded outcome: A-2: PASSED",
      "<!--\nRecorded outcome: A-2-ACTIVATED: PASSED\n-->",
      "<!-- Recorded outcome: A-2-ACTIVATED: PASSED -->",
      "```\nRecorded outcome: A-2-ACTIVATED: PASSED\n```",
      "~~~text\nRecorded outcome: A-2-ACTIVATED: PASSED\n~~~",
      "```\nRecorded outcome: A-2-ACTIVATED: PASSED",
    ]) {
      const result = recordedStage("mode", records(modeCode + e2("RT-14: passed"), { [F1_EVIDENCE]: text }));
      expect("inconsistent" in result || result.stage === "local", text).toBe(true);
    }
  });

  it("evidence files: closed format on the raw text (review round 5)", () => {
    const line = "Recorded outcome: A-2-ACTIVATED: PASSED";
    const passed = (text: string): boolean => evidencePassed(text, "A-2-ACTIVATED");
    // A clean file passes, also with CRLF line ends and indented (not fenced) command output.
    expect(passed(`# F1\n\nOwner authorization recorded.\n\n    $ caddy reload\n    ok\n\n${line}\n`)).toBe(true);
    expect(passed(`# F1\r\n\r\n${line}\r\n`)).toBe(true);
    // The reviewer's case: a PASSED line, a paragraph mentioning `<!--` in a code span, then a FAILED line.
    expect(passed(`${line}\n\nThe log filter drops \`<!--\` markers.\n\nRecorded outcome: A-2-ACTIVATED: FAILED\n`)).toBe(false);
    // Any comment marker or fence line anywhere fails the file closed, wherever the record line stands.
    for (const text of [
      `${line}\n\nSee \`<!--\` in the template.\n`,
      `${line}\n\nAn arrow --> in prose.\n`,
      `<!-- note -->\n${line}\n`,
      `${line} <!-- note -->\n`,
      `\`\`\`\`markdown\n\`\`\`\n${line}\n\`\`\`\`\n`,
      `\`\`\`\`\n\`\`\`\n\`\`\`\`\n${line}\n`,
      `~~~\n\`\`\`\n${line}\n\`\`\`\n~~~\n`,
      `   \`\`\`\n${line}\n   \`\`\`\n`,
      `    \`\`\`\n${line}\n`,
      `\`\`\` x \`\n${line}\n`,
      `\`\`\`\n${line}\n`,
      `~~~~\n~~~\n${line}\n`,
      `\`\`\`\nexample\n\`\`\`\n${line}\n`,
      `<!--\n\`\`\`\n-->\n${line}\n`,
      `\`\`\`\n<!--\n\`\`\`\n${line}\n`,
    ])
      expect(passed(text), text).toBe(false);
    // The record line exactly once, and the identifier exactly once in the whole file.
    expect(passed(`${line}\n${line}\n`)).toBe(false);
    expect(passed(`${line}\nas the line Recorded outcome: A-2-ACTIVATED: says\n`)).toBe(false);
    expect(passed(` ${line}\n`)).toBe(false);
    expect(passed(`${line} \n`)).toBe(false);
    // Another id's line does not interfere.
    expect(passed(`${line}\nRecorded outcome: A-2: FAILED\n`)).toBe(true);
  });

  it("the execution record: closed format on the raw section 10 (review round 5)", () => {
    const e2Row = "| E2 | b | c | 1 | APPROVE | `RT-14: passed` |";
    // A comment or fence line anywhere in section 10: nothing of it counts, and every stage line fails.
    for (const rows of [`${modeCode}<!-- ${e2Row} -->\n`, `${modeCode}<!--\n${e2Row}\n-->\n`, `${modeCode}\`\`\`markdown\n${e2Row}\n\`\`\`\n`, `${modeCode}~~~\n${e2Row}\n~~~\n`, `${modeCode}<!-- an unclosed comment\n${e2Row}\n`, `${modeCode}${e2Row}\nNotes mention \`-->\`.\n`]) {
      const given = records(rows);
      expect("inconsistent" in recordedStage("mode", given), rows).toBe(true);
      for (const line of new Set(candidates("mode"))) expect(stageProblems("mode", line, given)).not.toEqual([]);
    }
    // A comment or fence OUTSIDE section 10 does not matter.
    const outside: Records = { tasks: `# Tasks\n\n<!-- a note -->\n\`\`\`\nexample\n\`\`\`\n\n${header}${modeCode}${e2Row}\n\n## 11. Next\n\n<!-- after -->\n`, evidence: () => undefined };
    expect(recordedStage("mode", outside)).toEqual({ stage: "local", localIncomplete: false, released: false });
    // A task id in more than one row of the section: that task is not recorded.
    expectOnly("mode", records(`${modeCode}${e2Row}\n${e2Row}\n`), "interim");
    expectOnly("mode", records(`${modeCode}${e2Row}\n| E2 | | | | | |\n`), "interim");
    expectOnly("mode", records(`${modeCode}| C1 | b | c | 2 | APPROVE | |\n`), "not_built");
    // No section 10 at all: the records cannot be read.
    expect("inconsistent" in recordedStage("mode", { tasks: "# Tasks\n", evidence: () => undefined })).toBe(true);
  });

  it("records that contradict each other fail every line", () => {
    const contradictions = [
      records(row("B1", "APPROVE") + e2("RT-14: passed")),
      records(modeCode, activation),
      records(modeCode + e2("RT-14: passed") + f1, { [F1_EVIDENCE]: "Recorded outcome: A-2: PASSED" }),
      records(modeCode + e2("RT-14: passed") + row("F2", "APPROVE"), { ...activation, [F2_EVIDENCE]: "Recorded outcome: F2: PASSED" }),
    ];
    for (const given of contradictions) {
      expect("inconsistent" in recordedStage("mode", given)).toBe(true);
      for (const line of new Set(candidates("mode"))) expect(stageProblems("mode", line, given)).not.toEqual([]);
    }
  });

  it("zUSDC: every stage is reachable, stale lines fail, and the records are read the same way", () => {
    const code = row("CZ1", "APPROVE") + row("CZ2", "APPROVE");
    const e3 = row("E3", "APPROVE", "`A-6 (a): passed`");
    const zfRow = row("ZF", "APPROVE", "`A-7: passed`");
    expectOnly("zusdc", records(modeCode), "not_built");
    expectOnly("zusdc", records(row("CZ1", "APPROVE")), "not_built");
    expectOnly("zusdc", records(code), "interim");
    expectOnly("zusdc", records(code + row("E3", "APPROVE", "`A-6 (a): passed / not run`")), "interim");
    expectOnly("zusdc", records(code + row("E3", "APPROVE", "`A-6 (a): passed` A-7 pending")), "interim");
    expectOnly("zusdc", records(code + e3), "local");
    expectOnly("zusdc", records(code + e3, { [ZF_EVIDENCE]: "Recorded outcome: A-7-ACTIVATED: PASSED" }), "restricted");
    expectOnly("zusdc", records(code + e3 + zfRow, { [ZF_EVIDENCE]: "Recorded outcome: A-7-ACTIVATED: PASSED\nRecorded outcome: A-7: PASSED" }), "restricted");
    expectOnly("zusdc", records(code + e3 + zfRow, { [ZF_EVIDENCE]: "Recorded outcome: A-7-ACTIVATED: PASSED\nRecorded outcome: A-7: PASSED\nRecorded outcome: A-7-AVAILABLE: PASSED" }), "available");
    expectOnly("zusdc", records(code + e3 + zfRow, { [ZF_EVIDENCE]: "Recorded outcome: A-7-ACTIVATED: PASSED\nRecorded outcome: A-7: PASSED\n<!-- Recorded outcome: A-7-AVAILABLE: PASSED -->" }), "local"); // a comment marker: the whole file is not recorded
    expect("inconsistent" in recordedStage("zusdc", records(code, { [ZF_EVIDENCE]: "Recorded outcome: A-7-ACTIVATED: PASSED" }))).toBe(true);
    expect("inconsistent" in recordedStage("zusdc", records(code + e3, { [ZF_EVIDENCE]: "Recorded outcome: A-7-ACTIVATED: PASSED\nRecorded outcome: A-7-AVAILABLE: PASSED" }))).toBe(true);
  });
});

describe("stage lines (D-5, O-5): this repository's lines against this repository's records", () => {
  const records: Records = { tasks: read("specs/requester-executor-tasks.md"), evidence: readIfPresent };

  for (const subject of ["mode", "zusdc"] as const) {
    it(`${SUBJECT_LABEL[subject]}: the three files carry the same line, and it is exactly the recorded stage's wording`, () => {
      const lines = ["docs/STATUS.md", "packages/toolkit/README.md", "docs/ARCHITECTURE.md"].map((file) => stageLine(file, subject));
      expect(new Set(lines).size).toBe(1);
      expect(stageProblems(subject, lines[0]!, records)).toEqual([]);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// The toolkit README against the toolkit's own texts and options (C-1, C-4, Z-9)
// ---------------------------------------------------------------------------------------------------------------

describe("toolkit README: modes, options and cost", () => {
  const readme = collapse(read("packages/toolkit/README.md"));
  const cli = read("packages/toolkit/src/cli.ts");

  it("names the mode options the toolkit has, and no option it lacks", () => {
    for (const option of ["--mode requester-executor", "--mode witness-executor --acknowledge-executor-plaintext", "--acceptance"]) {
      expect(readme).toContain(option);
      expect(cli).toContain(option.split(" ")[0]);
    }
    if (!cli.includes("--inbound") && !cli.includes('"inbound"')) expect(readme).toContain("there is no `--inbound` option");
  });

  it("states the cost as setup does", () => {
    const setupText = MODE_LINES.join(" ");
    for (const figure of ["4.2 s", "1.5 GiB", "2 GiB", "1 Mbit/s"]) {
      expect(setupText).toContain(figure);
      expect(readme).toContain(figure);
    }
    expect(readme).toContain("paid but not verified");
  });
});
