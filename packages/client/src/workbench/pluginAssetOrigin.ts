/**
 * The documents plugin frames run: the single-file plugin frames this build shipped
 * (`/plugin-frames/*.html`, built by `vite.plugin.config.ts`), each fetched once at boot and handed
 * to `iframe.srcdoc`.
 *
 * Why `srcdoc` and not a URL: the frame is `sandbox="allow-scripts"` with no `allow-same-origin`,
 * so its document must be able to run without fetching anything -- an opaque origin matches
 * `'self'` for nothing, cannot fetch a `blob:` this page minted (blob URLs are origin-bound), and a
 * loopback `http://` server is mixed content under WebKit's secure `tauri://` page (a black pane
 * on macOS). And Tauri's IPC classifies a frame by the URL its message arrives from: every URL this
 * app serves itself, custom schemes included, counts as local and would inherit this window's
 * capabilities, while `about:srcdoc` is remote and refused. The frame inherits this page's CSP,
 * which names every inline script's hash (`scripts/plugin-frame-csp.mjs`).
 *
 * One state per bundle URL, resolved independently: a build that ships one frame and not another
 * blocks only the one that is missing.
 */

import { ASSET_STUDIO_BUNDLE_URL, PLUGIN_BUNDLE_URLS } from "./pluginBundles.js";

export type PluginAssetOriginState =
  | { kind: "pending" }
  | { kind: "ready"; srcdoc: string }
  | { kind: "blocked" };

const PENDING: PluginAssetOriginState = { kind: "pending" };
const states = new Map<string, PluginAssetOriginState>();
const waiters = new Map<string, Array<() => void>>();
const started = new Set<string>();

function settle(url: string, next: PluginAssetOriginState): void {
  states.set(url, next);
  const pending = waiters.get(url) ?? [];
  waiters.delete(url);
  for (const wake of pending) wake();
}

export function pluginAssetOriginState(url: string = ASSET_STUDIO_BUNDLE_URL): PluginAssetOriginState {
  return states.get(url) ?? PENDING;
}

export function whenPluginAssetOriginResolved(url: string = ASSET_STUDIO_BUNDLE_URL): Promise<void> {
  if (pluginAssetOriginState(url).kind !== "pending") return Promise.resolve();
  return new Promise((resolve) => {
    const list = waiters.get(url) ?? [];
    list.push(resolve);
    waiters.set(url, list);
  });
}

/** A frame document is self-contained by construction; one that still fetches a script is refused. */
export function isSelfContainedPluginDocument(html: string): boolean {
  return /<script\b[^>]*type="module"[^>]*>[^<]/.test(html) && !/<script\b[^>]*\bsrc=/.test(html);
}

/** Resolve each URL once. The web build has no daemon route for plugins, so it is blocked outright. */
export async function resolvePluginAssetOrigin(
  entry: string | readonly string[] = PLUGIN_BUNDLE_URLS,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const urls = typeof entry === "string" ? [entry] : entry;
  await Promise.all(urls.map(async (url) => {
    if (started.has(url)) return;
    started.add(url);
    if (typeof CADRE_TARGET !== "undefined" && CADRE_TARGET === "web") {
      settle(url, { kind: "blocked" });
      return;
    }
    try {
      const response = await fetchImpl(url);
      const html = response.ok ? await response.text() : "";
      settle(url, isSelfContainedPluginDocument(html) ? { kind: "ready", srcdoc: html } : { kind: "blocked" });
    } catch {
      settle(url, { kind: "blocked" });
    }
  }));
}

declare const CADRE_TARGET: string | undefined;

export function resetPluginAssetOriginForTest(): void {
  started.clear();
  states.clear();
  waiters.clear();
}

export function setPluginAssetOriginForTest(next: PluginAssetOriginState, url: string = ASSET_STUDIO_BUNDLE_URL): void {
  started.add(url);
  settle(url, next);
}
