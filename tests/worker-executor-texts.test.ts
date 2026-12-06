/**
 * Worker-executor task WD1 (requirements WD-1…WD-7, WM-7; design 11; tasks 4A "WD1 <-> WB"; test WET-14 for the static
 * texts): the generated body-privacy regions of `README.md`, `docs/**` and `packages/toolkit/README.md`, the generator
 * `scripts/sync-body-privacy-texts.mjs`, the mode's forbidden phrases, and the WD-5 run labels of evidence files.
 *
 * The repository's files stay in the release's state: the other states are generated only in scratch copies under the
 * OS temporary directory. The scanners here are regression guards over this repository's texts, not proofs (see the
 * generator's header for what "a body-privacy sentence" is taken to be).
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import {
  BODY_PRIVACY_STATE,
  bodyPrivacySentence,
  runLabel,
  witnessDisclosureWorkerExecutor,
  workerExecutorDisclosures,
  workerExecutorNonClaims,
  workerInstructionsExecutor,
  type BodyPrivacyState,
} from "../packages/protocol/src/index.js";
import { requesterExecutorWitnessDisclosure } from "../witness/src/gateway.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative: string): string => readFileSync(path.join(repo, relative), "utf8");
const STATES: readonly BodyPrivacyState[] = ["demonstrated", "inconclusive", "contrary"];

// ---------------------------------------------------------------------------------------------------------------
// The generator, loaded as the plain ES module it is (its own interface typed here).
// ---------------------------------------------------------------------------------------------------------------

interface TextFunctions {
  readonly bodyPrivacySentence: typeof bodyPrivacySentence;
  readonly workerExecutorDisclosures: typeof workerExecutorDisclosures;
  readonly witnessDisclosureWorkerExecutor: typeof witnessDisclosureWorkerExecutor;
  readonly runLabel: typeof runLabel;
  readonly requesterExecutorWitnessDisclosure: typeof requesterExecutorWitnessDisclosure;
}
interface Region {
  readonly id: string;
  readonly line: number;
  readonly start: number;
  readonly end: number;
}
interface Generator {
  readonly REGION_IDS: readonly string[];
  documentationFiles(root: string): string[];
  regionTexts(fns: TextFunctions, state: BodyPrivacyState): Readonly<Record<string, string>>;
  parseRegions(text: string, file?: string): { regions: Region[]; problems: string[] };
  rewriteRegions(text: string, texts: Readonly<Record<string, string>>, file?: string): { text: string; problems: string[] };
  bodyPrivacyFindings(text: string, file?: string, runs?: ReadonlyMap<string, { readonly label: string }>): { file: string; sentence: string; pattern: string }[];
  visibleBlocks(text: string): string[];
  readonly ALLOWED_OUTSIDE: readonly { readonly file: string; readonly sentence: string; readonly reason: string }[];
  runLabels(fns: TextFunctions): RunLabels;
  runRecordProblems(root: string, labels: RunLabels): string[];
  runRecords(root: string, labels: RunLabels): { problems: string[]; runs: Map<string, { state: BodyPrivacyState; label: string }> };
  syncTree(root: string, texts: Readonly<Record<string, string>>, options: { check: boolean; labels?: RunLabels }): { changed: string[]; problems: string[]; written: boolean };
}
type RunLabels = Readonly<Record<BodyPrivacyState, { readonly subetha: string; readonly operatorSuffix: string }>>;
const generatorFile = path.join(repo, "scripts", "sync-body-privacy-texts.mjs");
const gen = (await import(pathToFileURL(generatorFile).href)) as Generator;

const FNS: TextFunctions = { bodyPrivacySentence, workerExecutorDisclosures, witnessDisclosureWorkerExecutor, runLabel, requesterExecutorWitnessDisclosure };

/** What each region id must hold, written here independently of the generator's own mapping. */
const expectedText = (id: string, state: BodyPrivacyState): string => {
  switch (id) {
    case "sentence":
      return bodyPrivacySentence(state);
    case "worker-executor-disclosure":
      return workerExecutorDisclosures(state)[1]!;
    case "requester-executor-disclosure":
      return requesterExecutorWitnessDisclosure(state);
    case "witness-disclosure":
      return witnessDisclosureWorkerExecutor(state);
    case "run-label-subetha":
      return runLabel(true, undefined, state);
    default:
      throw new Error(`no such region id: ${id}`);
  }
};

const docFiles = (): string[] => gen.documentationFiles(repo);

/** The text with every region's content removed (markers kept): what the generator must never change. */
const outsideRegions = (text: string): string => {
  const { regions } = gen.parseRegions(text);
  let out = "";
  let at = 0;
  for (const region of regions) {
    out += text.slice(at, region.start);
    at = region.end;
  }
  return out + text.slice(at);
};

const scratchDirs: string[] = [];
afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});
/** A scratch copy of the documentation files (and nothing else). */
function scratchCopy(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wd1-texts-"));
  scratchDirs.push(dir);
  for (const file of docFiles()) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    cpSync(path.join(repo, file), path.join(dir, file));
  }
  return dir;
}

/** Whitespace collapsed, comments and Markdown emphasis or code marks removed (region contents are kept). */
const visible = (text: string): string => text.replace(/<!--[\s\S]*?-->/g, "").replace(/[*`]/g, "").replace(/\s+/g, " ");

// ---------------------------------------------------------------------------------------------------------------

describe("the generator: the documented command", () => {
  it("`node scripts/sync-body-privacy-texts.mjs --check` passes on this repository and writes nothing", () => {
    const before = docFiles().map((file) => read(file));
    const run = spawnSync(process.execPath, [generatorFile, "--check"], { cwd: repo, encoding: "utf8", timeout: 60_000 });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`all match the state "${BODY_PRIVACY_STATE}"`);
    expect(docFiles().map((file) => read(file))).toEqual(before);
  });

  it("refuses unknown arguments (a state cannot be chosen on the command line)", () => {
    for (const args of [["--state", "demonstrated"], ["--check", "--check"], ["demonstrated"]]) {
      const run = spawnSync(process.execPath, [generatorFile, ...args], { cwd: repo, encoding: "utf8", timeout: 60_000 });
      expect(run.status, args.join(" ")).toBe(2);
    }
  });

  it("maps every region id to its protocol function, for every state", () => {
    expect([...gen.REGION_IDS].sort()).toEqual(["requester-executor-disclosure", "run-label-subetha", "sentence", "witness-disclosure", "worker-executor-disclosure"]);
    for (const state of STATES) {
      const texts = gen.regionTexts(FNS, state);
      for (const id of gen.REGION_IDS) expect(texts[id], `${id} / ${state}`).toBe(expectedText(id, state));
    }
    expect(() => gen.regionTexts(FNS, "unknown" as BodyPrivacyState)).toThrow();
  });
});

const LABELS = gen.runLabels(FNS);

/**
 * Body-privacy findings over a repository's documentation files, with the validated run records of its evidence
 * (exactly as `syncTree` passes them), so that a citation's exact historical label is exempt and nothing else is.
 */
function repositoryFindings(root: string): string[] {
  const { runs } = gen.runRecords(root, LABELS);
  return gen.documentationFiles(root).flatMap((file) => gen.bodyPrivacyFindings(readFileSync(path.join(root, file), "utf8"), file, runs).map((finding) => `${file}: ${finding.sentence}`));
}

/**
 * Wording of a state other than the release's in a static file. A validated historical label is taken out of the
 * block that cites its run first (the same exemption), so a cited run of another state keeps its label.
 */
function otherStateWording(root: string): string[] {
  const { runs } = gen.runRecords(root, LABELS);
  const others = STATES.filter((state) => state !== BODY_PRIVACY_STATE);
  const forbidden = [
    ...others.flatMap((state) => gen.REGION_IDS.map((id) => expectedText(id, state)).filter((text) => !gen.REGION_IDS.some((id) => expectedText(id, BODY_PRIVACY_STATE) === text))),
    ...(BODY_PRIVACY_STATE === "demonstrated" ? [] : ["does not disclose the response body", "did not disclose the response body"]),
    ...(BODY_PRIVACY_STATE === "contrary" ? [] : [`${bodyPrivacySentence("contrary")}`]),
  ].map((phrase) => phrase.replace(/\s+/g, " ").toLowerCase());
  const files = [...gen.documentationFiles(root), ...(existsSync(path.join(root, "specs", "README.md")) ? ["specs/README.md"] : [])];
  return files.flatMap((file) => {
    const blocks = gen.visibleBlocks(readFileSync(path.join(root, file), "utf8")).map((block) => {
      let rest = block;
      for (const [name, run] of runs) if (block.includes(name)) rest = rest.split(run.label).join(" ");
      return rest;
    });
    const text = blocks.join("\n").replace(/\s+/g, " ").toLowerCase();
    return forbidden.filter((phrase) => text.includes(phrase)).map((phrase) => `${file}: ${phrase}`);
  });
}

describe("the repository's files: regions in the release's state, nothing about body privacy outside them", () => {
  it("every region equals its function for the release's state; no malformed marker; no body-privacy sentence outside a region", () => {
    for (const file of docFiles()) {
      const text = read(file);
      const { regions, problems } = gen.parseRegions(text, file);
      expect(problems).toEqual([]);
      for (const region of regions) expect(text.slice(region.start, region.end), `${file}:${region.line}`).toBe(expectedText(region.id, BODY_PRIVACY_STATE));
    }
    expect(repositoryFindings(repo)).toEqual([]);
  });

  it("every region id is used, so a wrong mapping cannot go unnoticed", () => {
    const used = new Set(docFiles().flatMap((file) => gen.parseRegions(read(file)).regions.map((region) => region.id)));
    expect([...used].sort()).toEqual([...gen.REGION_IDS].sort());
  });

  it("no wording of another state is present in a static file (a cited run's validated historical label excepted)", () => {
    expect(otherStateWording(repo)).toEqual([]);
  });

  it("the two repository-wide assertions on historical citations: valid in each recorded state passes; an extra claim fails", () => {
    for (const state of STATES) {
      const valid = (extra: string): string => {
        const dir = scratchCopy();
        mkdirSync(path.join(dir, "evidence"));
        writeFileSync(path.join(dir, "evidence", "worker-executor-wf3-wa8.md"), `# Run\n\nRecord kind: run of worker-executor mode\n\nBody-privacy state at the time of the run: ${state}\n\n${runLabel(true, undefined, state)}\n`);
        const readme = path.join(dir, "README.md");
        writeFileSync(readme, `${readFileSync(readme, "utf8")}\n\n- The paid run ([record](evidence/worker-executor-wf3-wa8.md)): ${runLabel(true, undefined, state)}${extra}\n`);
        return dir;
      };
      const clean = valid("");
      expect(gen.runRecordProblems(clean, LABELS), state).toEqual([]);
      expect(repositoryFindings(clean), state).toEqual([]);
      expect(otherStateWording(clean), state).toEqual([]);
      // The same citation with an extra, unqualified claim in its block.
      expect(repositoryFindings(valid(" The Verifier never read the response.")).length, state).toBeGreaterThan(0);
      if (BODY_PRIVACY_STATE !== "demonstrated") expect(otherStateWording(valid(` ${bodyPrivacySentence("demonstrated")}`)).length, state).toBeGreaterThan(0);
    }
  });

  it("no region sits on a stage line (the stage lines are task S's, not generated)", () => {
    for (const file of ["README.md", "docs/STATUS.md", "packages/toolkit/README.md", "docs/ARCHITECTURE.md"]) {
      for (const line of read(file).split("\n").filter((entry) => entry.startsWith("**Stage, "))) expect(line).not.toContain("body-privacy");
    }
  });

  it("the mode is described in the README, the architecture document and the toolkit README, with WD-6's statements", () => {
    for (const file of ["README.md", "docs/HOW-IT-WORKS.md", "docs/ARCHITECTURE.md", "packages/toolkit/README.md"]) expect(read(file)).toContain("worker-executor");
    // The full description moved from README.md to docs/HOW-IT-WORKS.md (README restructured 2026-12-07); the README
    // links it.
    expect(read("README.md")).toContain("docs/HOW-IT-WORKS.md");
    const readme = visible(read("docs/HOW-IT-WORKS.md"));
    expect(readme).toContain("The witness records which key attached each session");
    expect(readme).toContain("verified; worker not attributed");
    expect(readme).toContain("not deployed");
    expect(readme).toContain("Recovery after a crash is not unattended");
    expect(visible(read("packages/toolkit/README.md"))).toContain("Recovery after a crash is not unattended");
  });

  it("no local path in the documentation", () => {
    for (const file of [...docFiles(), "specs/README.md"]) expect(read(file), file).not.toMatch(/\/Users\/|\/home\/[a-z]|\/private\/tmp\//);
  });
});

describe("the generator: every state in a scratch copy, the repository untouched", () => {
  const before = docFiles().map((file) => [file, read(file)] as const);

  for (const state of STATES) {
    it(`${state}: each region becomes its function's text, nothing outside the markers changes, a second run changes nothing`, () => {
      const dir = scratchCopy();
      const texts = gen.regionTexts(FNS, state);
      const first = gen.syncTree(dir, texts, { check: false });
      expect(first.problems).toEqual([]);
      expect(first.written).toBe(true);
      for (const [file, original] of before) {
        const now = readFileSync(path.join(dir, file), "utf8");
        expect(outsideRegions(now), file).toBe(outsideRegions(original));
        const { regions } = gen.parseRegions(now, file);
        for (const region of regions) expect(now.slice(region.start, region.end)).toBe(expectedText(region.id, state));
        expect(gen.bodyPrivacyFindings(now, file)).toEqual([]);
      }
      const snapshot = before.map(([file]) => readFileSync(path.join(dir, file), "utf8"));
      const second = gen.syncTree(dir, texts, { check: false });
      expect(second.changed).toEqual([]);
      expect(before.map(([file]) => readFileSync(path.join(dir, file), "utf8"))).toEqual(snapshot);
      expect(gen.syncTree(dir, texts, { check: true }).problems).toEqual([]);
      // The state's sentence is where the regions are, and the other states' sentences are not.
      const all = visible(snapshot.join("\n"));
      expect(all).toContain(bodyPrivacySentence(state));
      for (const other of STATES.filter((entry) => entry !== state)) expect(all.includes(bodyPrivacySentence(other)), other).toBe(false);
      // `--check` for another state reports every differing region and writes nothing.
      const other = STATES.find((entry) => entry !== state)!;
      const checked = gen.syncTree(dir, gen.regionTexts(FNS, other), { check: true });
      expect(checked.problems.length).toBeGreaterThan(0);
      expect(checked.problems.every((problem) => problem.includes("differs from the text of the release's state"))).toBe(true);
      expect(before.map(([file]) => readFileSync(path.join(dir, file), "utf8"))).toEqual(snapshot);
    });
  }

  it("the repository's own files were not changed by any of the above", () => {
    for (const [file, original] of before) expect(read(file), file).toBe(original);
  });
});

describe("the generator on fixtures: markers, the write rule, sentences outside regions", () => {
  const texts = gen.regionTexts(FNS, "inconclusive");
  const open = (id: string): string => `<!-- body-privacy:${id} -->`;
  const close = (id: string): string => `<!-- /body-privacy:${id} -->`;

  it("rewrites only between the markers, and is idempotent", () => {
    const text = `# T\n\nBefore ${open("sentence")}old text${close("sentence")} after.\n\n- item ${open("run-label-subetha")}${close("run-label-subetha")}\n`;
    const first = gen.rewriteRegions(text, texts);
    expect(first.problems).toEqual([]);
    expect(first.text).toBe(`# T\n\nBefore ${open("sentence")}${texts["sentence"]}${close("sentence")} after.\n\n- item ${open("run-label-subetha")}${texts["run-label-subetha"]}${close("run-label-subetha")}\n`);
    expect(gen.rewriteRegions(first.text, texts).text).toBe(first.text);
  });

  it("refuses malformed markers and then writes nothing", () => {
    const cases = [
      `${open("nope")}x${close("nope")}`,
      `${open("sentence")}x`,
      `x${close("sentence")}`,
      `${open("sentence")}x${close("witness-disclosure")}`,
      `${open("sentence")}${open("sentence")}x${close("sentence")}${close("sentence")}`,
      `${open("sentence")}\nx\n${close("sentence")}`,
      "<!--body-privacy:sentence-->x<!--/body-privacy:sentence-->",
      "<!-- body-privacy sentence -->x",
    ];
    for (const body of cases) {
      expect(gen.parseRegions(body).problems.length, body).toBeGreaterThan(0);
      expect(gen.rewriteRegions(body, texts).text).toBe(body);
    }
    const dir = scratchCopy();
    const readme = path.join(dir, "README.md");
    const broken = `${readFileSync(readme, "utf8")}\n${open("sentence")}x\n`;
    writeFileSync(readme, broken);
    const toolkit = path.join(dir, "packages", "toolkit", "README.md");
    const stale = readFileSync(toolkit, "utf8").replace(`${open("sentence")}${texts["sentence"]}`, `${open("sentence")}stale`);
    writeFileSync(toolkit, stale);
    const result = gen.syncTree(dir, texts, { check: false });
    expect(result.written).toBe(false);
    expect(result.problems.length).toBeGreaterThan(0);
    expect(readFileSync(readme, "utf8")).toBe(broken);
    expect(readFileSync(toolkit, "utf8")).toBe(stale);
  });

  it("finds a body-privacy sentence outside a region, and none inside one", () => {
    const hits = (text: string): number => gen.bodyPrivacyFindings(text).length;
    expect(hits(`It said: ${open("sentence")}${texts["sentence"]}${close("sentence")} Done.`)).toBe(0);
    expect(hits(`It said: ${open("witness-disclosure")}${texts["witness-disclosure"]}${close("witness-disclosure")}`)).toBe(0);
    for (const sentence of [
      bodyPrivacySentence("demonstrated"),
      bodyPrivacySentence("inconclusive"),
      bodyPrivacySentence("contrary"),
      "The Verifier sees the full\nGET request (with its payment header) but not the response body.",
      "Whether it can obtain the response body has not been demonstrated.",
      "The Router verifies the TLS session without seeing the request or response.",
      "SubEtha **cannot** see the response.",
      "> The worker did not see\n> the response.",
      "The response is not disclosed to SubEtha.",
      "| Verifier | sees the request; the response body is not available to the front |",
    ])
      expect(hits(sentence), sentence).toBeGreaterThan(0);
    // Sentences about the request alone, or with no party of SubEtha's side, are not hits.
    for (const sentence of ["The Verifier sees the request, including its payment header, the status line and the receipt header.", "The response body and the proof bundle are not published.", "Response body up to 704 bytes, TLS 1.2.", "The requester decrypts its own copy."])
      expect(hits(sentence), sentence).toBe(0);
  });

  /** Body-privacy claims an ordinary edit could write: affirmative privacy, contrary evidence and uncertainty. */
  const ORDINARY_CLAIMS: readonly string[] = [
    // The review's four.
    "The Verifier cannot read the response.",
    "The response is hidden from SubEtha.",
    "SubEtha's Verifier can read the response.",
    "Whether the Verifier can read the response remains unproven.",
    // Twelve more.
    "The front never learns the answer.",
    "SubEtha is not able to access the body of the reply.",
    "The response body stays private to the requester, not SubEtha.",
    "The protocol keeps the result of the call confidential.",
    "Responses are encrypted to the requester, so the witness learns nothing of them.",
    "The plaintext is invisible to SubEtha's front.",
    "It may be that the Verifier observes the response.",
    "The witness could obtain the body.",
    "SubEtha does not receive the answer.",
    "No operator of SubEtha can view the response.",
    "The response is opaque to the Verifier.",
    "The Verifier is able to see the plaintext of the response.",
    // Inline formatting and other forms of a listed word (review round 2).
    "The Verifier can read the _response_.",
    "The Verifier is _reading_ the response.",
    "The witness encrypts the answer.",
    "The Verifier can __read__ the res&#112;onse.",
    "The Ver​ifier reads the response.",
    "SubEtha's front ~~cannot~~ can `observe` the [response](x.md).",
    "The protocol <em>reveals</em> the body to the front.",
    "SubEtha's Verifier decrypted the result of the call.",
  ];

  it("the complete check path reports each ordinary body-privacy claim added to a document, and none when it sits in no file", () => {
    const labels = gen.runLabels(FNS);
    const dir = scratchCopy();
    expect(gen.syncTree(dir, texts, { check: true, labels }).problems).toEqual([]);
    const readme = path.join(dir, "README.md");
    const original = readFileSync(readme, "utf8");
    for (const claim of ORDINARY_CLAIMS) {
      for (const file of ["README.md", path.join("docs", "ARCHITECTURE.md"), path.join("packages", "toolkit", "README.md")]) {
        const target = path.join(dir, file);
        const before = readFileSync(target, "utf8");
        writeFileSync(target, `${before}\n\n${claim}\n`);
        const problems = gen.syncTree(dir, texts, { check: true, labels }).problems;
        // The file had no finding before (asserted above), so any finding on it is this claim's (normalized) sentence.
        expect(problems.some((problem) => problem.startsWith(`${file}: body-privacy sentence outside a region`)), `${file}: ${claim}`).toBe(true);
        writeFileSync(target, before);
      }
    }
    expect(readFileSync(readme, "utf8")).toBe(original);
    expect(gen.syncTree(dir, texts, { check: true, labels }).problems).toEqual([]);
  });

  it("an allow-listed sentence is allowed only exactly, on its file; a changed or moved one is a hit; an unused entry is reported", () => {
    for (const entry of gen.ALLOWED_OUTSIDE) {
      expect(gen.bodyPrivacyFindings(`${entry.sentence}\n`, entry.file)).toEqual([]);
      expect(gen.bodyPrivacyFindings(`${entry.sentence}\n`, "elsewhere.md").length, entry.sentence).toBeGreaterThan(0);
      expect(gen.bodyPrivacyFindings(`${entry.sentence.replace(/\.$/, "")}, and the Verifier cannot read it.\n`, entry.file).length).toBeGreaterThan(0);
    }
    const dir = scratchCopy();
    const entry = gen.ALLOWED_OUTSIDE[0]!;
    const target = path.join(dir, entry.file);
    writeFileSync(target, readFileSync(target, "utf8").replace(entry.sentence.slice(0, 40), "Changed: your agent hires"));
    expect(gen.syncTree(dir, texts, { check: true }).problems.some((problem) => problem.includes("allow-list entry no longer used"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Forbidden phrases of this mode (design 11.3, WD-3), over the documentation and the mode's exported texts.
// ---------------------------------------------------------------------------------------------------------------

const MODE_FORBIDDEN: readonly string[] = [
  "the proof identifies the worker",
  "proof identifies the worker",
  "the worker could not cheat",
  "could not cheat",
  "the worker did not see",
  "SubEtha cannot see the response",
  "SubEtha did not see the response body",
  "SubEtha does not see the response body",
  "trustless",
];
const phraseRegex = (phrase: string): RegExp => new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+"), "i");
/** "trustless" is allowed only negated, in the sentences D1's allow-list already reviews ("not a … trustless proof"). */
const negatedTrustless = (text: string): string => text.replace(/not a (portable or )?trustless( or portable)? proof/gi, "");

describe("forbidden phrases of the worker-executor mode", () => {
  it("none in the documentation", () => {
    for (const file of [...docFiles(), "specs/README.md"]) {
      const text = negatedTrustless(visible(read(file)));
      for (const phrase of MODE_FORBIDDEN) expect(phraseRegex(phrase).test(text), `${file}: ${phrase}`).toBe(false);
    }
  });

  it("none in the mode's texts, in any state", () => {
    for (const state of STATES) {
      const texts = [
        ...workerExecutorDisclosures(state),
        ...workerExecutorNonClaims(state).filter((line) => !/not a portable or trustless proof$/.test(line)),
        witnessDisclosureWorkerExecutor(state),
        runLabel(true, undefined, state),
        runLabel(false, "Example Operator", state),
        workerInstructionsExecutor(),
      ];
      for (const text of texts) for (const phrase of MODE_FORBIDDEN) expect(phraseRegex(phrase).test(text), `${state}: ${phrase} in "${text}"`).toBe(false);
    }
  });

  it("the scan catches the phrases (self-test)", () => {
    for (const phrase of MODE_FORBIDDEN) expect(phraseRegex(phrase).test(negatedTrustless(visible(`In this mode ${phrase.replace(/ /g, "\n")} at all.`))), phrase).toBe(true);
    expect(phraseRegex("trustless").test(negatedTrustless("This is not a portable or trustless proof."))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// WD-5: run labels of evidence files, consistent with the body-privacy state each file records.
// ---------------------------------------------------------------------------------------------------------------

/**
 * THE RULE (the generator's `runRecordProblems`, also run by `--check`; the rollout tasks WF… write to it):
 *  - every `evidence/worker-executor-*.md` declares itself with exactly one line, either
 *    `Record kind: run of worker-executor mode` or `Record kind: experiment or gate (no run of worker-executor mode)`;
 *    no other evidence file may carry either line or a state line;
 *  - a run record has exactly one line `Body-privacy state at the time of the run: <state>` and the WD-5 label of that
 *    state (SubEtha's, or `The worker in this run was operated by "<name>", not by SubEtha.` plus, only when
 *    demonstrated, the past-tense body sentence); no demonstrated wording in a run of another state; "SubEtha did not
 *    see the response" only in a demonstrated, operator-labelled run with D-2's trust statement in the same paragraph;
 *  - every paragraph, list item or table row of README, docs, the toolkit README, specs/README.md and every evidence
 *    file that names a run record (file name, with or without `.md`, link targets included) carries that run's
 *    recorded label; a run label outside a generated region stands only in a block that cites a run record.
 */
type RecordFiles = Readonly<Record<string, string>>;
/** A minimal repository: the three documentation files plus the evidence files given. */
function fixtureRoot(evidence: RecordFiles, docs: Readonly<{ readme?: string; architecture?: string; toolkit?: string; specs?: string }> = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wd1-wd5-"));
  scratchDirs.push(dir);
  mkdirSync(path.join(dir, "docs"));
  mkdirSync(path.join(dir, "packages", "toolkit"), { recursive: true });
  mkdirSync(path.join(dir, "evidence"));
  mkdirSync(path.join(dir, "specs"));
  writeFileSync(path.join(dir, "README.md"), docs.readme ?? "# R\n");
  writeFileSync(path.join(dir, "docs", "ARCHITECTURE.md"), docs.architecture ?? "# A\n");
  writeFileSync(path.join(dir, "packages", "toolkit", "README.md"), docs.toolkit ?? "# T\n");
  writeFileSync(path.join(dir, "specs", "README.md"), docs.specs ?? "# S\n");
  for (const [name, text] of Object.entries(evidence)) writeFileSync(path.join(dir, "evidence", name), text);
  return dir;
}
const RUN = "Record kind: run of worker-executor mode";
const GATE = "Record kind: experiment or gate (no run of worker-executor mode)";
const stateLine = (state: BodyPrivacyState): string => `Body-privacy state at the time of the run: ${state}`;
const runFile = (state: BodyPrivacyState, label: string, extra = ""): string => `# Run\n\n${RUN}\n\n${stateLine(state)}\n\n${label}\n${extra}`;
const D2 = "The verification is a statement to someone who trusts SubEtha, not a portable proof.";

describe("WD-5: run labels in evidence files follow the state each file records", () => {
  const labels = gen.runLabels(FNS);
  const problemsOf = (evidence: RecordFiles, docs: Parameters<typeof fixtureRoot>[1] = {}): string[] => gen.runRecordProblems(fixtureRoot(evidence, docs), labels);
  const sub = (state: BodyPrivacyState): string => runLabel(true, undefined, state);

  it("this repository: every worker-executor evidence file is declared (WX1 and WX2a as gates), no run is cited unlabelled", () => {
    expect(gen.runRecordProblems(repo, labels)).toEqual([]);
    for (const name of readdirSync(path.join(repo, "evidence")).filter((entry) => entry.startsWith("worker-executor-") && entry.endsWith(".md"))) {
      expect(read(path.join("evidence", name)).split("\n").filter((line) => line === RUN || line === GATE), name).toHaveLength(1);
    }
    expect(read("evidence/worker-executor-wx1.md")).toContain(`\n${GATE}\n`);
    expect(read("evidence/worker-executor-wx2a.md")).toContain(`\n${GATE}\n`);
  });

  it("run records: declared, with one state and that state's label", () => {
    for (const state of STATES) expect(problemsOf({ "worker-executor-wf3-wa8.md": runFile(state, sub(state)) })).toEqual([]);
    expect(problemsOf({ "worker-executor-independent-operator.md": runFile("inconclusive", runLabel(false, 'Op "A"', "inconclusive")) })).toEqual([]);
    expect(problemsOf({ "worker-executor-independent-operator.md": runFile("demonstrated", runLabel(false, "Op", "demonstrated")) })).toEqual([]);
    expect(problemsOf({ "worker-executor-wx9.md": `# Gate\n\n${GATE}\n` })).toEqual([]);
    const bad: RecordFiles[] = [
      { "worker-executor-extra-run.md": `# A run, undeclared\n\n${sub("inconclusive")}\n` },
      { "worker-executor-extra-run.md": "# Nothing declared at all\n" },
      { "worker-executor-extra-run.md": `${RUN}\n${GATE}\n` },
      { "worker-executor-wf3-wa8.md": `# Run\n\n${RUN}\n\n${sub("inconclusive")}\n` },
      { "worker-executor-wf3-wa8.md": `# Run\n\n${RUN}\n\n${stateLine("inconclusive")}\n` },
      { "worker-executor-wf3-wa8.md": runFile("inconclusive", sub("demonstrated")) },
      { "worker-executor-wf3-wa8.md": runFile("demonstrated", sub("inconclusive")) },
      { "worker-executor-wf3-wa8.md": `${runFile("inconclusive", sub("inconclusive"))}${stateLine("demonstrated")}\n` },
      { "worker-executor-independent-operator.md": runFile("demonstrated", runLabel(false, "Op", "inconclusive")) },
      { "worker-executor-wx9.md": `# Gate\n\n${GATE}\n\n${stateLine("inconclusive")}\n` },
      { "worker-executor-wx9.md": `# Gate\n\n${GATE}\n\n${sub("inconclusive")}\n` },
      { "summary.md": `# Summary\n\n${RUN}\n` },
      { "summary.md": `# Summary\n\n${stateLine("inconclusive")}\n` },
      { "summary.md": `# Summary\n\nA run: ${sub("inconclusive")}\n` },
    ];
    for (const evidence of bad) expect(problemsOf(evidence), JSON.stringify(evidence)).not.toEqual([]);
  });

  it("citations carry the run's recorded label, in documents and in other evidence files, also when only linked", () => {
    const run = { "worker-executor-wf3-wa8.md": runFile("inconclusive", sub("inconclusive")) };
    const labelled = `- The paid run ([record](evidence/worker-executor-wf3-wa8.md)): ${sub("inconclusive")}\n`;
    expect(problemsOf(run, { readme: labelled })).toEqual([]);
    expect(problemsOf({ ...run, "README.md": `# Evidence\n\n${labelled}` })).toEqual([]);
    // Unlabelled: a link only, a bare name, in docs, in the toolkit README, in specs/README.md, in an evidence summary.
    const unlabelled = [
      { readme: "See [the paid run](evidence/worker-executor-wf3-wa8.md).\n" },
      { architecture: "The run worker-executor-wf3-wa8 passed.\n" },
      { toolkit: "| Run | worker-executor-wf3-wa8.md |\n" },
      { specs: "- evidence/worker-executor-wf3-wa8.md\n" },
    ];
    for (const docs of unlabelled) expect(problemsOf(run, docs).some((problem) => problem.includes("cites worker-executor-wf3-wa8 without its label")), JSON.stringify(docs)).toBe(true);
    expect(problemsOf({ ...run, "README.md": "# Evidence\n\n- [WA-8](worker-executor-wf3-wa8.md): the paid run.\n" }).some((problem) => problem.includes("evidence/README.md: cites"))).toBe(true);
    // The label of another state, or the label in another paragraph, is not the run's label.
    const demonstratedRun = { "worker-executor-wf3-wa8.md": runFile("demonstrated", sub("demonstrated")) };
    expect(problemsOf(demonstratedRun, { readme: `- worker-executor-wf3-wa8: ${sub("inconclusive")}\n` })).not.toEqual([]);
    expect(problemsOf(run, { readme: `The run worker-executor-wf3-wa8.\n\n${sub("inconclusive")}\n` })).not.toEqual([]);
    // A run label outside a region that cites no run record.
    expect(problemsOf({}, { readme: `A label alone: ${sub("inconclusive")}\n` }).some((problem) => problem.includes("cites no run record"))).toBe(true);
    // Inside a generated region (the README's statement of the rule) it is not a citation.
    expect(problemsOf({}, { readme: `Label: "<!-- body-privacy:run-label-subetha -->${sub("inconclusive")}<!-- /body-privacy:run-label-subetha -->"\n` })).toEqual([]);
  });

  it("'SubEtha did not see the response' needs a demonstrated, operator-labelled run and D-2's trust statement in every paragraph that says it", () => {
    const claim = "SubEtha did not see the response body in this run.";
    const operator = runLabel(false, "Op", "demonstrated");
    expect(problemsOf({ "worker-executor-independent-operator.md": runFile("demonstrated", operator, `\n${claim} ${D2}\n`) })).toEqual([]);
    expect(problemsOf({ "worker-executor-independent-operator.md": runFile("demonstrated", operator, `\n${claim} ${D2}\n\nAgain: ${claim} ${D2}\n`) })).toEqual([]);
    for (const evidence of [
      { "worker-executor-independent-operator.md": runFile("demonstrated", operator, `\n${claim}\n`) },
      { "worker-executor-independent-operator.md": runFile("demonstrated", operator, `\n${claim}\n\n${D2}\n`) },
      // One qualified paragraph does not cover an unqualified one elsewhere in the record (review round 2).
      { "worker-executor-independent-operator.md": runFile("demonstrated", operator, `\n${claim} ${D2}\n\nAlso: ${claim}\n`) },
      { "worker-executor-wf3-wa8.md": runFile("demonstrated", sub("demonstrated"), `\n${claim} ${D2}\n`) },
      { "worker-executor-independent-operator.md": runFile("inconclusive", runLabel(false, "Op", "inconclusive"), `\n${claim} ${D2}\n`) },
    ])
      expect(problemsOf(evidence), JSON.stringify(evidence)).not.toEqual([]);
  });

  /** The real documentation files in a scratch copy, plus `evidence` files and a block appended to the README. */
  const completeCheck = (evidence: RecordFiles, readmeBlock: string): string[] => {
    const dir = scratchCopy();
    mkdirSync(path.join(dir, "evidence"));
    for (const [name, text] of Object.entries(evidence)) writeFileSync(path.join(dir, "evidence", name), text);
    const readme = path.join(dir, "README.md");
    writeFileSync(readme, `${readFileSync(readme, "utf8")}\n\n${readmeBlock}\n`);
    return gen.syncTree(dir, gen.regionTexts(FNS, BODY_PRIVACY_STATE), { check: true, labels }).problems;
  };

  it("complete path: a valid historical citation passes, in the release's state and in another state", () => {
    for (const state of STATES) {
      const run = { "worker-executor-wf3-wa8.md": runFile(state, sub(state)) };
      expect(completeCheck(run, `- The paid run ([record](evidence/worker-executor-wf3-wa8.md)): ${sub(state)}`), state).toEqual([]);
      const operator = runLabel(false, "Op", state);
      expect(completeCheck({ "worker-executor-independent-operator.md": runFile(state, operator) }, `The independent run, worker-executor-independent-operator: ${operator}`), state).toEqual([]);
    }
  });

  it("complete path: only the exact label of the cited run is exempt; an extra claim in the same block is a hit", () => {
    const run = { "worker-executor-wf3-wa8.md": runFile("inconclusive", sub("inconclusive")) };
    const hit = (problems: string[]): boolean => problems.some((problem) => problem.startsWith("README.md: body-privacy sentence outside a region"));
    expect(hit(completeCheck(run, `- worker-executor-wf3-wa8: ${sub("inconclusive")} The Verifier never read the response.`))).toBe(true);
    expect(hit(completeCheck(run, `- worker-executor-wf3-wa8: The Verifier never read the response. ${sub("inconclusive")}`))).toBe(true);
    // A label of another state than the run recorded is not exempt (and is not the run's label).
    const demonstratedRun = { "worker-executor-wf3-wa8.md": runFile("demonstrated", sub("demonstrated")) };
    const wrong = completeCheck(demonstratedRun, `- worker-executor-wf3-wa8: ${sub("inconclusive")}`);
    expect(wrong.some((problem) => problem.includes("cites worker-executor-wf3-wa8 without its label"))).toBe(true);
    // A demonstrated label with no citation stays a body-privacy hit.
    expect(hit(completeCheck({}, `${sub("demonstrated")}`))).toBe(true);
    // A label of a run that is cited in ANOTHER block is not exempt here.
    expect(hit(completeCheck(demonstratedRun, `- worker-executor-wf3-wa8: ${sub("demonstrated")}\n\nAgain: ${sub("demonstrated")}`))).toBe(true);
  });

  it("the documented command reports a WD-5 problem in the repository's own layout", () => {
    const dir = scratchCopy();
    mkdirSync(path.join(dir, "evidence"));
    writeFileSync(path.join(dir, "evidence", "worker-executor-extra-run.md"), `# Run\n\n${sub("inconclusive")}\n`);
    expect(gen.syncTree(dir, gen.regionTexts(FNS, BODY_PRIVACY_STATE), { check: true, labels }).problems.some((problem) => problem.includes("worker-executor-extra-run.md"))).toBe(true);
  });
});
