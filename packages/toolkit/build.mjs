// Bundles the toolkit (its sources and the repository modules it imports, including the vendored MIT Router client)
// into one ES module, dist/poc.mjs. The runtime dependencies stay external and are installed from package.json.
// Run from the repository root: node packages/toolkit/build.mjs
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(here, "package.json"), "utf8"));

await build({
  entryPoints: [path.join(here, "src/main.ts")],
  outfile: path.join(here, "dist/poc.mjs"),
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
