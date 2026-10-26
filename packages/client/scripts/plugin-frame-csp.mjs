// The plugin frame loader's inline script hash, and the shipped CSP with it appended.
//
// Every plugin frame is loaded through a sandboxed `iframe.srcdoc`, so it inherits the main
// document's policy, and an inline module script under `script-src 'self' 'wasm-unsafe-eval'` runs
// only if that policy also names its hash. Only **one** document is hashed: the loader,
// `dist-plugin/plugin-frame-loader.html` (built by `vite.plugin.config.ts` through
// `scripts/build-plugin-packages.mjs`). A package's frame is never hashed -- it may have been
// installed at runtime, after the policy was compiled into the app -- so the loader receives it as a
// document from the host and runs each of its module scripts as a `blob:` import, which the policy
// admits with `script-src blob:` (spec 2026-09-08 §3.3). `scripts/tauri.mjs` adds the hash for
// `tauri dev|build`, and `e2e/csp.spec.ts` adds it to the policy it serves, from this one function
// so the two cannot disagree.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_FRAME_DIR = resolve(PACKAGE_DIR, "dist-plugin");
export const PLUGIN_FRAME_LOADER_FILE = resolve(PLUGIN_FRAME_DIR, "plugin-frame-loader.html");

/** The documents the policy hashes: the loader when it is built, else nothing. */
export function pluginFrameFiles() {
  return existsSync(PLUGIN_FRAME_LOADER_FILE) ? [PLUGIN_FRAME_LOADER_FILE] : [];
}
export const TAURI_CONF_FILE = resolve(PACKAGE_DIR, "src-tauri", "tauri.conf.json");

/** `'sha256-…'` for every inline `<script>` in `html`, in document order. */
export function inlineScriptHashes(html) {
  const hashes = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(match[1])) continue;
    hashes.push(`'sha256-${createHash("sha256").update(match[2], "utf8").digest("base64")}'`);
  }
  return hashes;
}

/** `csp` with every document's script hashes appended to `script-src`. Throws on a document with no inline script. */
export function cspWithPluginFrame(csp, html) {
  const documents = Array.isArray(html) ? html : [html];
  const hashes = documents.flatMap((document) => {
    const found = inlineScriptHashes(document);
    if (found.length === 0) throw new Error("a plugin frame has no inline script to hash; is dist-plugin/plugin-frame-loader.html a single-file build?");
    return found;
  });
  return csp
    .split(";")
    .map((directive) => directive.trim())
    .filter(Boolean)
    .map((directive) => (directive.startsWith("script-src ") ? `${directive} ${hashes.join(" ")}` : directive))
    .join("; ");
}

/**
 * `tauri.conf.json`'s policy with nothing added: what the phone app ships. Its entry runs no plugin
 * host, so there is no frame loader to hash, and a build of it must not need one. Read from the same
 * file rather than copied, so the phone's policy cannot drift from the desktop's.
 */
export function baseCsp() {
  return JSON.parse(readFileSync(TAURI_CONF_FILE, "utf8")).app.security.csp;
}

/** The policy the packaged app ships: `tauri.conf.json`'s, plus the loader's hash. */
export function shippedCsp() {
  const conf = JSON.parse(readFileSync(TAURI_CONF_FILE, "utf8"));
  const files = pluginFrameFiles();
  if (files.length === 0) throw new Error("the plugin frame loader is not built; run `node scripts/build-plugin-packages.mjs`");
  return cspWithPluginFrame(conf.app.security.csp, files.map((file) => readFileSync(file, "utf8")));
}
