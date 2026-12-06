// Bundles the toolkit (its sources and the repository modules it imports, including the vendored MIT Router client)
// into one ES module, dist/poc.mjs. The runtime dependencies stay external and are installed from package.json.
// Run from the repository root: node packages/toolkit/build.mjs [<output directory>]   (default: packages/toolkit/dist)
//
// Beside the bundle goes dist/gated-supervise.mjs, unchanged: the gated supervisor of requester-executor mode is a
// process of its own, started by path, and packages/runtime/src/gated-exec.ts resolves it next to its own module
// (`new URL("./gated-supervise.mjs", import.meta.url)`), which in the bundle is next to poc.mjs.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(here, "package.json"), "utf8"));
const outDir = process.argv[2] === undefined ? path.join(here, "dist") : path.resolve(process.argv[2]);
const SUPERVISOR = "gated-supervise.mjs";

await build({
  entryPoints: [path.join(here, "src/main.ts")],
  outfile: path.join(outDir, "poc.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: Object.keys(pkg.dependencies),
  banner: { js: "#!/usr/bin/env node" },
  // No absolute paths of the build machine in the output (esbuild writes relative paths in comments only).
  legalComments: "inline",
  sourcemap: false,
  minify: false,
  logLevel: "warning",
});

// The bundle must still look for the supervisor beside itself; a build that changed that would ship a mode that
// cannot start anything.
const bundle = readFileSync(path.join(outDir, "poc.mjs"), "utf8");
if (!bundle.includes(`new URL("./${SUPERVISOR}", import.meta.url)`)) throw new Error(`the bundle no longer resolves ./${SUPERVISOR} beside itself`);
mkdirSync(outDir, { recursive: true });
copyFileSync(path.join(here, "../runtime/src", SUPERVISOR), path.join(outDir, SUPERVISOR));
