/**
 * The deployment files of the worker-executor increment (task WS3; design 5.5, 7.1, 7.5; requirements WO-2…WO-4).
 *
 * TEMPLATE checks only, like the template part of `catalogue-example.test.ts`: they read the example files as text and
 * assert that agreed lines are there, that nothing wider was added, and that the env examples carry names and
 * placeholders only. They do not adapt or load a Caddy configuration, mount a filesystem, start a unit or send a
 * request. THEY ARE NOT SAFETY EVIDENCE: what Caddy routes, whether the grant stream passes it, whether the log filter
 * hides the header, and whether a run root passes the service's checks are shown by tasks WE2, WF1, WF2 (WX-3) on real
 * instances. The JavaScript regular expressions below stand in for Caddy's RE2 ones only because the patterns use the
 * syntax both share.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  classifyGrantRequest,
  GRANT_PATH,
  GRANT_UPGRADE_TOKEN,
  grantSessionPath,
  grantViewPath,
  HEADER_GRANT_SESSION_REQUEST,
  MAX_GRANT_BODY_BYTES,
  MAX_WORKER_EXECUTION_RESPONSE_BYTES,
  WORKER_EXECUTOR_BOUNDS_V1,
} from "../../packages/protocol/src/execution-grant.js";
import { HEADER_SESSION_NONCE, isSessionPathPaymentId, MAX_SESSION_REQUEST_CHARS } from "../../packages/protocol/src/verifier-session.js";
import { MAX_WORKER_PAYLOAD_BYTES } from "../../packages/protocol/src/witness.js";

const ROOT = path.join(__dirname, "../..");
const DEPLOY = path.join(ROOT, "live/deploy");
const read = (name: string): string => readFileSync(path.join(DEPLOY, name), "utf8");

const caddy = read("witness.Caddyfile");
const deployMd = readFileSync(path.join(ROOT, "live/DEPLOY.md"), "utf8");

/** Tasks 4A: the environment names WK2 parses and WS3 documents (worker side). */
const WORKER_EXECUTOR_NAMES = [
  "WORKER_EXECUTOR",
  "WORKER_EXECUTOR_PAUSE_FILE",
  "WORKER_WITNESS_ORIGINS",
  "SUBETHA_ZKTLS_DELIVERY_BIN",
  "SUBETHA_ZKTLS_SRS_DAT",
  "WORKER_DELIVERY_SHA256",
  "WORKER_RUN_DIR",
  "WORKER_EXECUTION_DIR",
  "WORKER_EXECUTOR_STORAGE",
].sort();

/** Go's canonical header-name form, as Caddy's log fields name headers. */
function canonicalHeader(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join("-");
}

/** `NAME=value` lines that are not comments. */
function assignments(text: string): Map<string, string> {
  return new Map(
    text
      .split("\n")
      .filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
  );
}

/** The text of one `handle @name { … }` block (up to the next blank line followed by a matcher or a section comment). */
function handleBlock(name: string): string {
  const start = caddy.indexOf(`handle @${name} {`);
  expect(start, `handle @${name}`).toBeGreaterThan(-1);
  const end = caddy.indexOf("\n\t}\n", start);
  return caddy.slice(start, end + 3);
}

/** The orig_uri pattern of one named matcher. */
function matcherPattern(name: string): { method: string; pattern: RegExp; source: string } {
  const found = new RegExp(`@${name} \\{\\n\\t\\tmethod ([A-Z ]+)\\n\\t\\tvars_regexp \\{http\\.request\\.orig_uri\\} (\\S+)\\n\\t\\}`).exec(caddy);
  expect(found, `@${name} matcher`).not.toBeNull();
  const [, method, source] = found as unknown as [string, string, string];
  return { method, pattern: new RegExp(source), source };
}

describe("template: the Caddy site text for the grant routes (not a routing test)", () => {
  it("holds exactly three grant matchers, which route what the protocol builds and nothing its classifier does not own", () => {
    const matchers = { register: matcherPattern("grant_register"), view: matcherPattern("grant_read"), attach: matcherPattern("grant_session") } as const;
    expect(matchers.register).toMatchObject({ method: "POST", source: `^${GRANT_PATH}$` });
    // Every orig_uri pattern in the file that names the grant path family is one of these three.
    expect(caddy.split("\n").filter((line) => line.includes("vars_regexp") && line.includes("verifier-grants"))).toHaveLength(3);
    /** Which grant block Caddy would hand (method, raw target) to, as the template's text says. */
    const caddyRoute = (method: string, target: string): string | undefined =>
      (Object.entries(matchers) as [string, { method: string; pattern: RegExp }][]).find(([, m]) => m.method.split(" ").includes(method) && m.pattern.test(target))?.[0];
    /** The protocol's own route identification (classifier step 2): `not_found` means "not this path family". */
    const protocolFamily = (method: string, target: string): boolean => {
      const routed = classifyGrantRequest(method, target, [], 0);
      return !(routed.route === "refuse" && routed.code === "not_found");
    };

    // Ids around the protocol's id rule, kept or refused by its own predicate.
    const ids = ["x", "pay_01-a.b", "A", "a".repeat(64), "a".repeat(65), "", ".x", "x.", "-x", "_x", "x/y", "x%2Fy", "x y", "session", "é"];
    // Valid ids: the protocol's builders' targets are routed to the matching block.
    for (const id of ids.filter((candidate) => isSessionPathPaymentId(candidate))) {
      expect(caddyRoute("GET", grantViewPath(id)), id).toBe("view");
      expect(caddyRoute("GET", grantSessionPath(id)), id).toBe("attach");
    }
    expect(caddyRoute("POST", GRANT_PATH)).toBe("register");

    // Every (method, target) built from these pieces: whatever Caddy routes, the protocol's classifier owns; whatever
    // the classifier owns without a query string, Caddy routes (with one, the gateway would refuse it anyway).
    const shapes = (id: string): string[] => [
      GRANT_PATH, `${GRANT_PATH}/`, `${GRANT_PATH}/${id}`, `${GRANT_PATH}/${id}/session`, `${GRANT_PATH}/${id}/session/`,
      `${GRANT_PATH}/${id}/y`, `${GRANT_PATH}/${id}/session/y`, `${GRANT_PATH}?q=1`, `${GRANT_PATH}/${id}?q=1`,
      `${GRANT_PATH}/${id}/session?q=1`, `/V1/verifier-grants/${id}`, `/v1/./verifier-grants/${id}`, `//v1/verifier-grants/${id}`,
      `/v1/verifier-grants%2F${id}`, `${GRANT_PATH}/${id}%2Fsession`, `/prefix${GRANT_PATH}`, `${GRANT_PATH}x`,
    ];
    let routed = 0;
    for (const id of ids) {
      for (const target of shapes(id)) {
        for (const method of ["GET", "POST", "PUT", "DELETE", "HEAD"]) {
          const route = caddyRoute(method, target);
          if (route !== undefined) {
            routed += 1;
            expect(protocolFamily(method, target), `${method} ${target}`).toBe(true);
            expect(target.includes("?"), `${method} ${target}`).toBe(false);
          } else if (!target.includes("?")) {
            expect(protocolFamily(method, target), `${method} ${target} is the protocol's but not routed`).toBe(false);
          }
        }
      }
    }
    expect(routed).toBeGreaterThan(0);
  });

  it("gives each grant block the gateway as target, the client address, and body limits at or above the protocol's", () => {
    for (const name of ["grant_register", "grant_read", "grant_session"]) {
      const block = handleBlock(name);
      expect(block).toContain("reverse_proxy 127.0.0.1:8610 {");
      expect(block).toContain("header_up X-Forwarded-For {remote_host}");
      expect(block).not.toContain("stream_timeout");
    }
    const kib = (block: string): number => Number(/max_size (\d+)KiB/.exec(block)?.[1]) * 1024;
    // Never refuses a valid registration (the protocol's maximum body), and stays small.
    expect(kib(handleBlock("grant_register"))).toBeGreaterThanOrEqual(MAX_GRANT_BODY_BYTES);
    expect(kib(handleBlock("grant_register"))).toBeLessThanOrEqual(4 * 1024);
    expect(kib(handleBlock("grant_read"))).toBe(1024);
    expect(kib(handleBlock("grant_session"))).toBe(1024);
  });

  it("keeps a grant stream across reloads the way the session route does, from its first installation", () => {
    const block = handleBlock("grant_session");
    expect(block).toContain("flush_interval -1");
    expect(block).toContain("stream_close_delay 200s");
    expect(caddy).toContain(GRANT_UPGRADE_TOKEN);
  });

  it("names the log-filter line for the grantee session request, and the nonce line it shares with the session route", () => {
    expect(caddy).toContain(`#     request>headers>${canonicalHeader(HEADER_GRANT_SESSION_REQUEST)} delete`);
    expect(caddy).toContain(`#     resp_headers>${canonicalHeader(HEADER_SESSION_NONCE)} delete`);
    // The runbook installs the same line before the routes.
    expect(deployMd).toContain(`request>headers>${canonicalHeader(HEADER_GRANT_SESSION_REQUEST)} delete`);
    // The session request travels in a header far below the host's 16 KB header limit.
    expect(MAX_SESSION_REQUEST_CHARS).toBeLessThan(16_000);
  });

  it("keeps each route that existed before with its method, pattern, body limit, upstream and proxy settings", () => {
    // The directive lines of each legacy handle block (comments and blank lines dropped), as at the task's base commit.
    const ID = "[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}";
    const gatewayProxy = ["reverse_proxy 127.0.0.1:8610 {", "header_up X-Forwarded-For {remote_host}", "}"];
    const routerProxy = ["reverse_proxy 127.0.0.1:8510 {", "header_up -X-Router-Source", "}"];
    const legacy: { name: string; method: string; source: string; body: string[] }[] = [
      { name: "gateway_get", method: "GET", source: `^/v1/(witness|executions/${ID})$`, body: ["request_body {", "max_size 1KiB", "}", ...gatewayProxy] },
      { name: "gateway_post", method: "POST", source: "^/v1/(executions|execution-slots)$", body: ["request_body {", "max_size 64KiB", "}", ...gatewayProxy] },
      {
        name: "gateway_session",
        method: "GET",
        source: `^/v1/verifier-sessions/${ID}$`,
        body: ["request_body {", "max_size 1KiB", "}", "reverse_proxy 127.0.0.1:8610 {", "header_up X-Forwarded-For {remote_host}", "flush_interval -1", "stream_close_delay 200s", "}"],
      },
      { name: "router_buy", method: "POST", source: "^/v1/private/(quotes|purchases)$", body: ["request_body {", "max_size 16KiB", "}", ...routerProxy] },
      { name: "router_attest", method: "POST", source: `^/v1/private/purchases/${ID}/attest$`, body: ["request_body {", "max_size 384KiB", "}", ...routerProxy] },
      { name: "router_read", method: "GET", source: `^/v1/(private/purchases/${ID}/record|purchases/${ID})$`, body: ["request_body {", "max_size 1KiB", "}", ...routerProxy] },
      { name: "worker", method: "POST GET DELETE", source: "^/worker/mcp$", body: ["request_body {", "max_size 256KiB", "}", "rewrite * /mcp", "reverse_proxy 127.0.0.1:8790"] },
      { name: "worker01", method: "POST GET DELETE", source: "^/worker-01/mcp$", body: ["request_body {", "max_size 256KiB", "}", "rewrite * /mcp", "reverse_proxy 127.0.0.1:8791"] },
    ];
    const directives = (block: string): string[] =>
      block
        .split("\n")
        .slice(1, -1)
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("#"));
    for (const route of legacy) {
      expect(matcherPattern(route.name), route.name).toMatchObject({ method: route.method, source: route.source });
      const block = handleBlock(route.name);
      expect(directives(block), route.name).toEqual([...route.body]);
    }
    expect(caddy).toContain("vars_regexp {http.request.orig_uri} ^/$");
    expect(caddy.match(/vars_regexp/g)).toHaveLength(9 + 3);
    // The worker's route: the request limit is the worker's own; nothing limits the response (512 KiB answers pass).
    const worker = handleBlock("worker");
    expect(Number(/max_size (\d+)KiB/.exec(worker)?.[1]) * 1024).toBe(MAX_WORKER_PAYLOAD_BYTES);
    expect(MAX_WORKER_EXECUTION_RESPONSE_BYTES).toBe(512 * 1024);
    expect(caddy).not.toMatch(/response_body|max_buffer_size|response_buffers/);
    // The catch-all stays last.
    expect(caddy.trimEnd().endsWith("handle {\n\t\trespond 404\n\t}\n}")).toBe(true);
  });
});

describe("template: the env examples (names and placeholders only)", () => {
  const workerFiles = ["proof-of-call-worker.env.example", "proof-of-call-worker-01.env.example"];

  it("deploys the witness side of the mode off", () => {
    const set = assignments(read("proof-of-call-live.witness.env.example"));
    expect(set.get("WITNESS_WORKER_EXECUTOR")).toBe("0");
    // Nothing new beyond the switch: the allow-list, the pause file and the drain read are the existing ones.
    expect([...set.keys()].filter((name) => name.includes("WORKER") || name.includes("GRANT"))).toEqual(["WITNESS_WORKER_EXECUTOR"]);
  });

  for (const file of workerFiles) {
    it(`${file}: names exactly the worker-executor variables of tasks 4A, with only the switch set, to 0`, () => {
      const text = read(file);
      const named = new Set(text.match(/\b(?:WORKER_EXECUTOR\w*|WORKER_WITNESS_\w+|WORKER_RUN_DIR|WORKER_EXECUTION_DIR|WORKER_DELIVERY_\w+|SUBETHA_ZKTLS_\w+)\b/g) ?? []);
      expect([...named].sort()).toEqual(WORKER_EXECUTOR_NAMES);
      const set = assignments(text);
      for (const name of WORKER_EXECUTOR_NAMES) expect(set.has(name), name).toBe(name === "WORKER_EXECUTOR");
      expect(set.get("WORKER_EXECUTOR")).toBe("0");
      // The local-development override is never given as a line that could be uncommented into effect.
      expect(text).not.toMatch(/^#?\s*WORKER_EXECUTOR_STORAGE\s*=/m);
    });
  }

  it("keeps a separate run root and execution directory per worker, and each run root off the data directories", () => {
    const valueOf = (file: string, name: string): string => {
      const found = new RegExp(`^# ${name}=(\\S+)$`, "m").exec(read(file));
      expect(found, `${file} ${name}`).not.toBeNull();
      return (found as RegExpExecArray)[1] as string;
    };
    const [research, sub] = workerFiles as [string, string];
    expect(valueOf(research, "WORKER_RUN_DIR")).not.toBe(valueOf(sub, "WORKER_RUN_DIR"));
    expect(valueOf(research, "WORKER_EXECUTION_DIR")).not.toBe(valueOf(sub, "WORKER_EXECUTION_DIR"));
    for (const file of workerFiles) {
      const dataDir = assignments(read(file)).get("WORKER_DATA_DIR") as string;
      expect(valueOf(file, "WORKER_EXECUTION_DIR").startsWith(`${dataDir}/`)).toBe(true);
      expect(valueOf(file, "WORKER_RUN_DIR").startsWith(`${dataDir}`)).toBe(false);
      expect(valueOf(file, "WORKER_EXECUTION_DIR")).not.toBe(dataDir);
    }
  });

  it("holds no secret-shaped value and no developer-machine path in any file of this task", () => {
    const files = [
      "witness.Caddyfile",
      "proof-of-call-live.witness.env.example",
      ...workerFiles,
      "proof-of-call-worker.service",
      "proof-of-call-worker-01.service",
    ];
    for (const file of files) {
      const text = read(file);
      expect(text, file).not.toMatch(/\b[0-9a-fA-F]{64}\b/);
      expect(text, file).not.toMatch(/0x(?!0{40}\b)[0-9a-fA-F]{40}\b/);
      expect(text, file).not.toMatch(/sk-ant-|-----BEGIN|\/Users\/|\/home\//);
      for (const [name, value] of assignments(text)) {
        // A credential's value is a placeholder (`…_KEY_FILE` and other paths are not credentials).
        if (/(_KEY|TOKEN|SECRET|PASSWORD)$/.test(name)) expect(value, `${file} ${name}`).toMatch(/^<[^>]+>$|^\{"[^"]+":"<[^>]+>"\}$/);
      }
    }
  });
});

describe("template: the worker units' run root (the required form, commented)", () => {
  const units = [
    { file: "proof-of-call-worker.service", env: "proof-of-call-worker.env.example", user: "pocworker" },
    { file: "proof-of-call-worker-01.service", env: "proof-of-call-worker-01.env.example", user: "pocworker01" },
  ];

  for (const unit of units) {
    it(`${unit.file}: a 32 MiB tmpfs of the env example's run root, owned by its user, only in comments`, () => {
      const text = read(unit.file);
      const runDir = (/^# WORKER_RUN_DIR=(\S+)$/m.exec(read(unit.env)) as RegExpExecArray)[1] as string;
      const fstab = new RegExp(`^#\\s+tmpfs\\s+(\\S+)\\s+tmpfs\\s+(\\S+)\\s+0\\s+0$`, "m").exec(text);
      expect(fstab, "fstab line").not.toBeNull();
      const [, mountPoint, options] = fstab as unknown as [string, string, string];
      expect(mountPoint).toBe(runDir);
      const opts = options.split(",");
      expect(opts).toContain("size=32m");
      expect(32 * 1024 * 1024).toBe(WORKER_EXECUTOR_BOUNDS_V1.runFsBytesMax);
      for (const option of ["mode=0700", "nosuid", "nodev", "noexec", `uid=<uid-of-${unit.user}>`, `gid=<gid-of-${unit.user}>`]) expect(opts).toContain(option);
      // Nothing for the executor is in effect: the run-root lines exist only as comments.
      for (const line of text.split("\n").filter((entry) => entry.includes(runDir))) expect(line.trimStart().startsWith("#"), line).toBe(true);
      expect(text).toMatch(new RegExp(`^#.*RequiresMountsFor=${runDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
      expect(text).toMatch(new RegExp(`^# ReadWritePaths=${runDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    });
  }
});
