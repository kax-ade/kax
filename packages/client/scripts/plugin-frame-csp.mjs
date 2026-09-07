// The plugin frame's inline script hashes, and the shipped CSP with them appended.
//
// Every `dist-plugin/*.html` (built by `vite.plugin.config.ts`) is loaded through a sandboxed
// `iframe.srcdoc`, so it inherits the main document's policy. An inline module script under
// `script-src 'self' 'wasm-unsafe-eval'` runs only if that policy also names its hash -- which is
// what `scripts/tauri.mjs` adds for `tauri dev|build`, and what `e2e/csp.spec.ts` adds to the policy
// it serves, from this one function so the two cannot disagree.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_FRAME_DIR = resolve(PACKAGE_DIR, "dist-plugin");
export const PLUGIN_FRAME_FILE = resolve(PLUGIN_FRAME_DIR, "asset-studio.editor.html");

/** Every built frame document, sorted so the policy is the same whatever order the disk lists them. */
export function pluginFrameFiles() {
  return readdirSync(PLUGIN_FRAME_DIR).filter((name) => name.endsWith(".html") && name !== "aseprite.editor.html").sort().map((name) => resolve(PLUGIN_FRAME_DIR, name));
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

/** `csp` with every frame's script hashes appended to `script-src`. Throws on a frame with no inline script. */
export function cspWithPluginFrame(csp, html) {
  const documents = Array.isArray(html) ? html : [html];
  const hashes = documents.flatMap((document) => {
    const found = inlineScriptHashes(document);
    if (found.length === 0) throw new Error("a plugin frame has no inline script to hash; is dist-plugin/*.html a single-file build?");
    return found;
  });
  return csp
    .split(";")
    .map((directive) => directive.trim())
    .filter(Boolean)
    .map((directive) => (directive.startsWith("script-src ") ? `${directive} ${hashes.join(" ")}` : directive))
    .join("; ");
}

/** The policy the packaged app ships: `tauri.conf.json`'s, plus every built frame's hashes. */
export function shippedCsp() {
  const conf = JSON.parse(readFileSync(TAURI_CONF_FILE, "utf8"));
  const files = pluginFrameFiles();
  if (files.length === 0) throw new Error("no plugin frame is built; run `node scripts/build-plugin-frames.mjs`");
  return cspWithPluginFrame(conf.app.security.csp, files.map((file) => readFileSync(file, "utf8")));
}
