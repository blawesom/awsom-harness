#!/usr/bin/env node
// Bundle the OpenCode plugin into a self-contained, versioned ESM file.
//
// Why a bundle: OpenCode loads plugins by importing `dist/index.js` inside its
// long-running server process. Bare imports (`@awsom/core`) resolve to files in
// the harness repo, and a process's ESM module cache is keyed by URL: after a
// rebuild, a re-imported plugin could still pull a STALE `@awsom/core` from
// the process cache and crash on a config value the old schema rejects (this
// is exactly what broke the plugin machine-wide until the server was restarted).
// Inlining `@awsom/core` (and its deps) guarantees the plugin always validates
// config with the code it was built alongside.
//
// Why a versioned filename: the entry (`dist/index.js`) becomes a tiny re-export
// shim pointing at `awsom-plugin.<hash>.js`. Even inside a process that still
// caches the old shim, each build produces a NEW module URL, so any import that
// actually reads the current shim picks up the fresh bundle.
import { build } from "esbuild";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(here, "dist");

const result = await build({
  entryPoints: [path.join(here, "src/index.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "es2022",
  write: false,
  // Provided by OpenCode at runtime — must stay external so OpenCode's own copy
  // (branded IDs, plugin registry) is used. Node builtins are external via
  // platform=node.
  external: ["@opencode/plugin"],
  logLevel: "warning",
});

const code = result.outputFiles[0].text;
const hash = crypto.createHash("sha256").update(code).digest("hex").slice(0, 10);
const bundleFile = `awsom-plugin.${hash}.js`;
const bundlePath = path.join(distDir, bundleFile);

fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(bundlePath, code, "utf8");
fs.writeFileSync(path.join(distDir, "index.js"), `export { default } from "./${bundleFile}";\n`, "utf8");

// Drop superseded bundles, keeping only the current one.
for (const entry of fs.readdirSync(distDir)) {
  if (entry.startsWith("awsom-plugin.") && entry !== bundleFile) {
    fs.rmSync(path.join(distDir, entry), { force: true });
  }
}

console.log(`opencode-plugin: bundled -> dist/index.js -> ${bundleFile}`);
