// The plugin frame's inline script hashes, and the shipped CSP with them appended.
//
// `dist-plugin/asset-studio.html` (built by `vite.plugin.config.ts`) is loaded through a sandboxed
// `iframe.srcdoc`, so it inherits the main document's policy. An inline module script under
// `script-src 'self' 'wasm-unsafe-eval'` runs only if that policy also names its hash -- which is
// what `scripts/tauri.mjs` adds for `tauri dev|build`, and what `e2e/csp.spec.ts` adds to the policy
// it serves, from this one function so the two cannot disagree.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_FRAME_FILE = resolve(PACKAGE_DIR, "dist-plugin", "asset-studio.html");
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

/** `csp` with the frame's script hashes appended to `script-src`. Throws on a frame with no inline script. */
export function cspWithPluginFrame(csp, html) {
  const hashes = inlineScriptHashes(html);
  if (hashes.length === 0) throw new Error("the plugin frame has no inline script to hash; is dist-plugin/asset-studio.html a single-file build?");
  return csp
    .split(";")
    .map((directive) => directive.trim())
    .filter(Boolean)
    .map((directive) => (directive.startsWith("script-src ") ? `${directive} ${hashes.join(" ")}` : directive))
    .join("; ");
}

/** The policy the packaged app ships: `tauri.conf.json`'s, plus the built frame's hashes. */
export function shippedCsp() {
  const conf = JSON.parse(readFileSync(TAURI_CONF_FILE, "utf8"));
  return cspWithPluginFrame(conf.app.security.csp, readFileSync(PLUGIN_FRAME_FILE, "utf8"));
}
