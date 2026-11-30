/**
 * Builds dist/plugnz.mjs: one plain-JavaScript ESM bundle with a node
 * shebang, compilable by Bun but runnable by plain Node >= 22 — the published
 * artifact (spec: runtime-agnostic distribution). The dev tree keeps its
 * Bun shim at bin/plugnz.mjs; only the npm package ships dist/.
 */
import { build } from "bun";
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const entry = join(root, "scripts", "cli-entry.ts");
const outdir = join(root, "dist");
const hookRuntime = await build({
  entrypoints: [join(root, "src", "hooks.ts")],
  target: "node",
  format: "esm",
  naming: "hook-runtime.mjs",
  outdir,
  sourcemap: "none",
});
if (!hookRuntime.success || hookRuntime.outputs.length === 0) throw new Error("hook runtime bundle failed");
const protocol = await build({
  entrypoints: [join(root, "src", "command-hook-protocol.ts")], target: "node", format: "esm",
  naming: "command-hooks.mjs", outdir,
});
if (!protocol.success || !protocol.outputs.length) throw new Error("Hook protocol build failed");
copyFileSync(join(root, "src", "command-hooks.d.mts"), join(outdir, "command-hooks.d.mts"));
const library = await build({
  entrypoints: [join(root, "src", "inspect-plugin.ts")], target: "node", format: "esm",
  naming: "index.mjs", outdir, sourcemap: "none",
});
if (!library.success) throw new Error("Plugin inspection library build failed");
copyFileSync(join(root, "src", "inspection.d.mts"), join(outdir, "index.d.mts"));
copyFileSync(join(root, "src", "hook-api.d.mts"), join(outdir, "hook-api.d.mts"));
const result = await build({
  entrypoints: [entry],
  target: "node",
  format: "esm",
  naming: "plugnz.mjs",
  outdir,
  sourcemap: "none",
});
if (!result.success || result.outputs.length === 0) throw new Error("CLI bundle failed");
const bundled = readFileSync(join(outdir, "plugnz.mjs"), "utf8");
writeFileSync(join(outdir, "plugnz.mjs"), `#!/usr/bin/env node\n${bundled}`);
chmodSync(join(outdir, "plugnz.mjs"), 0o755);
console.log(`dist/plugnz.mjs ${(bundled.length / 1024).toFixed(0)} KiB`);
