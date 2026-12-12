/**
 * esbuild configuration for building the paperclipai CLI for npm.
 *
 * Bundles all workspace packages (@paperwork/*) into a single file.
 * Only packages declared in cli/package.json stay external; transitive
 * pure-ESM deps (e.g. postgres, zod) are bundled so standalone
 * `node cli/dist/index.js` never needs them resolvable at runtime.
 */

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Workspace packages that should NOT be bundled — they'll be published
// to npm and resolved at runtime (e.g. @paperwork/server uses dynamic import).
const externalWorkspacePackages = new Set([
  "@paperwork/server",
]);

// Collect external names strictly from cli/package.json
const pkg = JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8"));
const externals = new Set();
for (const name of Object.keys(pkg.dependencies || {})) {
  if (externalWorkspacePackages.has(name) || !name.startsWith("@paperwork/")) {
    externals.add(name);
  }
}
for (const name of Object.keys(pkg.optionalDependencies || {})) {
  externals.add(name);
}
// Also add all published workspace packages as external
for (const name of externalWorkspacePackages) {
  externals.add(name);
}

/** @type {import('esbuild').BuildOptions} */
export default {
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: "dist/index.js",
  banner: { js: "#!/usr/bin/env node" },
  external: [...externals].sort(),
  treeShaking: true,
  sourcemap: true,
};
