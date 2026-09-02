/**
 * The document a plugin editor frame runs: the single-file plugin frame this build shipped
 * (`/plugin-frames/asset-studio.html`, built by `vite.plugin.config.ts`), fetched once at boot and
 * handed to `iframe.srcdoc`.
 *
 * Why `srcdoc` and not a URL: the frame is `sandbox="allow-scripts"` with no `allow-same-origin`,
 * so its document must be able to run without fetching anything -- an opaque origin matches
 * `'self'` for nothing, cannot fetch a `blob:` this page minted (blob URLs are origin-bound), and a
 * loopback `http://` server is mixed content under WebKit's secure `tauri://` page (a black pane
 * on macOS). And Tauri's IPC classifies a frame by the URL its message arrives from: every URL this
 * app serves itself, custom schemes included, counts as local and would inherit this window's
 * capabilities, while `about:srcdoc` is remote and refused. The frame inherits this page's CSP,
 * which names the inline script's hash (`scripts/plugin-frame-csp.mjs`).
 */

import { ASSET_STUDIO_BUNDLE_URL } from "./pluginBundles.js";

export type PluginAssetOriginState =
  | { kind: "pending" }
  | { kind: "ready"; srcdoc: string }
  | { kind: "blocked" };

let state: PluginAssetOriginState = { kind: "pending" };
let waiters: Array<() => void> = [];
let started = false;

function settle(next: PluginAssetOriginState): void {
  state = next;
  const pending = waiters;
  waiters = [];
  for (const wake of pending) wake();
}

export function pluginAssetOriginState(): PluginAssetOriginState {
  return state;
}

export function whenPluginAssetOriginResolved(): Promise<void> {
  if (state.kind !== "pending") return Promise.resolve();
  return new Promise((resolve) => waiters.push(resolve));
}

/** A frame document is self-contained by construction; one that still fetches a script is refused. */
export function isSelfContainedPluginDocument(html: string): boolean {
  return /<script\b[^>]*type="module"[^>]*>[^<]/.test(html) && !/<script\b[^>]*\bsrc=/.test(html);
}

/** Resolve once. The web build has no daemon route for plugins, so it is blocked outright. */
export async function resolvePluginAssetOrigin(entry = ASSET_STUDIO_BUNDLE_URL, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (started) return;
  started = true;
  if (typeof CADRE_TARGET !== "undefined" && CADRE_TARGET === "web") {
    settle({ kind: "blocked" });
    return;
  }
  try {
    const response = await fetchImpl(entry);
    const html = response.ok ? await response.text() : "";
    settle(isSelfContainedPluginDocument(html) ? { kind: "ready", srcdoc: html } : { kind: "blocked" });
  } catch {
    settle({ kind: "blocked" });
  }
}

declare const CADRE_TARGET: string | undefined;

export function resetPluginAssetOriginForTest(): void {
  started = false;
  state = { kind: "pending" };
  waiters = [];
}

export function setPluginAssetOriginForTest(next: PluginAssetOriginState): void {
  started = true;
  settle(next);
}
