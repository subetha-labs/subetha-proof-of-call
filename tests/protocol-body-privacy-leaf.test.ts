/**
 * The body-privacy leaf module and `WITNESS_NON_CLAIMS[1]` (the last release blocker of requester-executor D1; the
 * follow-up decided in worker-executor tasks section 10, "From WD1").
 *
 * The core property is the initialization order. `types.ts` once imported `execution-grant.ts`, which made a cycle
 * (witness → validate → types → execution-grant → verifier-session) that stopped real processes with "Cannot access
 * 'HEADER_PRINCIPAL' before initialization" whenever `witness.ts` was loaded first. Unit tests in one process do not
 * see that: the order depends on which module a process loads FIRST. So every module of `packages/protocol/src` —
 * found by listing the directory, so a new module is covered without editing this test — is loaded first in a fresh
 * Node process, which then reads `WITNESS_NON_CLAIMS`, `BODY_PRIVACY_STATE` and functions of `execution-grant.ts`.
 */
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import * as leaf from "../packages/protocol/src/body-privacy.js";
import * as grant from "../packages/protocol/src/execution-grant.js";
import * as barrel from "../packages/protocol/src/index.js";
import * as types from "../packages/protocol/src/types.js";
import { WitnessFormatError } from "../packages/protocol/src/witness.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(REPO, "packages", "protocol", "src");
const MODULES = readdirSync(SRC)
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"))
  .sort();

/** The line as it stood before it followed the state (witness requirements section 6): the demonstrated wording. */
const DEMONSTRATED_LINE =
  "that the Verifier saw nothing of the call: it sees the full request, including its payment header, and the status line and receipt header; it does not see the response body through the protocol";
const EXPECTED_LINE = {
  demonstrated: DEMONSTRATED_LINE,
  inconclusive:
    "that the Verifier saw nothing of the call: it sees the full request, including its payment header, and the status line and receipt header; whether SubEtha's Verifier or front can obtain the response body has not been demonstrated",
  contrary: "that the Verifier saw nothing of the call: it sees the full request, including its payment header, and the status line and receipt header; SubEtha's Verifier or front can obtain the response body",
} as const;
const STATES = ["demonstrated", "inconclusive", "contrary"] as const;

describe("the leaf module", () => {
  it("imports nothing (no cycle can pass through it)", () => {
    const source = readFileSync(path.join(SRC, "body-privacy.ts"), "utf8");
    // No static or dynamic import and no re-export from another module (comments may mention module names).
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\bimport\b/);
    expect(code).not.toMatch(/\bfrom\s*["']/);
    expect(code).not.toMatch(/\brequire\s*\(/);
  });

  it("execution-grant re-exports the same state; the barrel's names are the modules' names, and no leaf-only name", () => {
    expect(grant.BODY_PRIVACY_STATE).toBe(leaf.BODY_PRIVACY_STATE);
    expect(barrel.BODY_PRIVACY_STATE).toBe(leaf.BODY_PRIVACY_STATE);
    expect(barrel.bodyPrivacySentence).toBe(grant.bodyPrivacySentence);
    for (const state of STATES) expect(grant.bodyPrivacySentence(state)).toBe(leaf.BODY_PRIVACY_SENTENCES[state]);
    // `index.ts` re-exports exactly these seven modules; the leaf is not one of them.
    expect(readFileSync(path.join(SRC, "index.ts"), "utf8")).not.toContain("body-privacy");
    for (const name of ["BODY_PRIVACY_SENTENCES", "isBodyPrivacyState", "bodyPrivacyClause", "witnessVerifierNonClaim"]) expect(Object.hasOwn(barrel, name), name).toBe(false);
  });

  it("bodyPrivacySentence still throws WitnessFormatError for an unknown state (the leaf's helpers throw TypeError)", () => {
    for (const bad of ["", "Demonstrated", "__proto__", "toString", null, 1]) {
      expect(() => grant.bodyPrivacySentence(bad as leaf.BodyPrivacyState), String(bad)).toThrow(WitnessFormatError);
      expect(() => leaf.witnessVerifierNonClaim(bad as leaf.BodyPrivacyState), String(bad)).toThrow(TypeError);
      expect(leaf.isBodyPrivacyState(bad)).toBe(false);
    }
  });
});

describe("WITNESS_NON_CLAIMS follows the body-privacy state", () => {
  it("the three wordings of the second line; demonstrated is the committed line byte for byte", () => {
    for (const state of STATES) expect(leaf.witnessVerifierNonClaim(state), state).toBe(EXPECTED_LINE[state]);
    // The clause of the other states is the state's sentence as the worker-executor non-claim words it.
    for (const state of ["inconclusive", "contrary"] as const) expect(grant.workerExecutorNonClaims(state)[5]!.endsWith(`; ${leaf.bodyPrivacyClause(state)}`)).toBe(true);
    for (const state of ["inconclusive", "contrary"] as const) expect(EXPECTED_LINE[state].endsWith(`; ${leaf.bodyPrivacyClause(state)}`)).toBe(true);
  });

  it("the list is the release state's; lines 1, 3 and 4 are unchanged (the report keys witness verdicts on line 1)", () => {
    expect(types.WITNESS_NON_CLAIMS).toEqual([
      "that the request or the response stayed private from SubEtha: SubEtha's executor runs the TLS client and sees both in plaintext (removing that plaintext after each execution is an operational control, not a cryptographic guarantee)",
      EXPECTED_LINE[leaf.BODY_PRIVACY_STATE],
      "anything to a party who does not trust SubEtha as the witness and, in proxy mode, its provider-facing network path: the verification is a statement to a requester who trusts SubEtha, not a portable or trustless proof",
      "that the worker is run independently of SubEtha, which runs the witness (gateway, executor, Router and Verifier)",
    ]);
    expect(Object.isFrozen(types.WITNESS_NON_CLAIMS)).toBe(true);
    expect(types.WITNESS_CALL_NON_CLAIMS).toEqual([...types.NON_CLAIMS, ...types.WITNESS_NON_CLAIMS]);
    expect(types.taskNonClaims({ ensWorker: true, commonOperator: true })).toEqual([...types.TASK_NON_CLAIMS, ...types.WITNESS_NON_CLAIMS, types.ENS_SIGNATURE_NON_CLAIM, types.COMMON_OPERATOR_NON_CLAIM]);
    if (leaf.BODY_PRIVACY_STATE !== "demonstrated") expect(types.WITNESS_NON_CLAIMS).not.toContain(DEMONSTRATED_LINE);
  });
});

/** Loads `first` as the first protocol module of a fresh process, then reads the values; resolves with its stdout. */
function loadFirst(first: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const script = [
    "const base = process.env.PROTOCOL_SRC_URL;",
    "const load = (name) => import(new URL(name, base).href);",
    "await load(process.env.PROTOCOL_FIRST);",
    'const types = await load("types.ts");',
    'const leaf = await load("body-privacy.ts");',
    'const grant = await load("execution-grant.ts");',
    'const index = await load("index.ts");',
    "process.stdout.write(JSON.stringify({",
    "  witness: types.WITNESS_NON_CLAIMS, sameList: index.WITNESS_NON_CLAIMS === types.WITNESS_NON_CLAIMS,",
    "  state: leaf.BODY_PRIVACY_STATE, grantState: grant.BODY_PRIVACY_STATE, indexState: index.BODY_PRIVACY_STATE,",
    "  sentence: grant.bodyPrivacySentence(), workerLines: grant.workerExecutorNonClaims(),",
    "}));",
  ].join("\n");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: REPO,
      env: { ...process.env, PROTOCOL_SRC_URL: `${pathToFileURL(SRC).href}/`, PROTOCOL_FIRST: first },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // "close", not "exit": the output streams are drained by then.
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe("initialization order: every protocol module can be the first one a process loads", () => {
  it("lists the modules the test runs (index, types, execution-grant, the leaf and the others)", () => {
    for (const name of ["index.ts", "types.ts", "execution-grant.ts", "body-privacy.ts", "witness.ts", "validate.ts", "verifier-session.ts", "delegated.ts", "order-id.ts"]) expect(MODULES).toContain(name);
  });

  it.each(MODULES)("%s first, in a fresh process: no ReferenceError, and the values are this process's", { timeout: 90_000 }, async (first) => {
    const { code, stdout, stderr } = await loadFirst(first);
    expect(stderr, `stderr of the process that loaded ${first} first`).not.toMatch(/ReferenceError|before initialization/);
    expect(code, stderr.slice(-2000)).toBe(0);
    const seen = JSON.parse(stdout) as Record<string, unknown>;
    expect(seen).toEqual({
      witness: [...types.WITNESS_NON_CLAIMS],
      sameList: true,
      state: leaf.BODY_PRIVACY_STATE,
      grantState: leaf.BODY_PRIVACY_STATE,
      indexState: leaf.BODY_PRIVACY_STATE,
      sentence: grant.bodyPrivacySentence(),
      workerLines: [...grant.workerExecutorNonClaims()],
    });
  });
});
