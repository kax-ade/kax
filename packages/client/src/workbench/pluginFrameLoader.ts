/**
 * The loader frame document, fetched once at boot and handed to `iframe.srcdoc` for every plugin
 * frame the pane builds.
 *
 * The app ships **one** frame document, `/plugin-frames/plugin-frame-loader.html`
 * (`plugins/frameLoader.ts`, built by `vite.plugin.config.ts` into `dist-plugin/`): it is the one
 * inline script the shipped CSP names a hash for (`scripts/plugin-frame-csp.mjs`), and a package's
 * own frame document -- which may have been installed after the policy was compiled into the app --
 * is never hashed. Instead the host posts that document to the loader, which checks it
 * (`planDocument`: no `<script src>`, at least one module, at most 32 MiB) and runs its module
 * scripts as `blob:` imports. So the check this module applies at boot is on the loader itself, and
 * the packages' documents are checked by the loader, at the moment they are handed over.
 *
 * Why `srcdoc` and not a URL: the frame is `sandbox="allow-scripts"` with no `allow-same-origin`,
 * so its document must be able to run without fetching anything -- an opaque origin matches
 * `'self'` for nothing, cannot fetch a `blob:` this page minted (blob URLs are origin-bound), and a
 * loopback `http://` server is mixed content under WebKit's secure `tauri://` page (a black pane
 * on macOS). And Tauri's IPC classifies a frame by the URL its message arrives from: every URL this
 * app serves itself, custom schemes included, counts as local and would inherit this window's
 * capabilities, while `about:srcdoc` is remote and refused. The frame inherits this page's CSP.
 *
 * The loader is a static file every build ships, the web build included, so nothing here is gated
 * on the target: a build that does not ship it is `blocked`, and no frame is created.
 *
 * **Intermediate state, until Task 13 of the plugin-packages plan:** the pane still opens each
 * built-in through its own bundled frame document (`pluginBundles.ts`'s `PLUGIN_BUNDLE_URLS`),
 * so this module still resolves one state per URL and the loader is one entry among them. The
 * loader is the default; the per-URL parameter goes when the pane switches to the loader.
 */

import { isSelfContainedPluginDocument } from "../plugins/frameLoader.js";
import { PLUGIN_BUNDLE_URLS } from "./pluginBundles.js";

export { isSelfContainedPluginDocument };

/**
 * Where the loader document is served from: by the `cadre-plugin-frames` vite plugin from
 * `dist-plugin/` in dev, and emitted into `dist/plugin-frames/` by the build. Root-relative, because
 * the page fetching it varies (`index.html` in the app, `scenarios.html` under the harness).
 */
export const PLUGIN_FRAME_LOADER_URL = "/plugin-frames/plugin-frame-loader.html";

export type PluginFrameLoaderState =
  | { kind: "pending" }
  | { kind: "ready"; srcdoc: string }
  | { kind: "blocked" };

const PENDING: PluginFrameLoaderState = { kind: "pending" };
const states = new Map<string, PluginFrameLoaderState>();
const waiters = new Map<string, Array<() => void>>();
const started = new Set<string>();

function settle(url: string, next: PluginFrameLoaderState): void {
  states.set(url, next);
  const pending = waiters.get(url) ?? [];
  waiters.delete(url);
  for (const wake of pending) wake();
}

export function pluginFrameLoaderState(url: string = PLUGIN_FRAME_LOADER_URL): PluginFrameLoaderState {
  return states.get(url) ?? PENDING;
}

export function whenPluginFrameLoaderResolved(url: string = PLUGIN_FRAME_LOADER_URL): Promise<void> {
  if (pluginFrameLoaderState(url).kind !== "pending") return Promise.resolve();
  return new Promise((resolve) => {
    const list = waiters.get(url) ?? [];
    list.push(resolve);
    waiters.set(url, list);
  });
}

/**
 * Resolve each document once: the loader, and (until Task 13) every bundled frame. A 404, a
 * document that is not self-contained, and a fetch that throws all settle to `blocked`.
 */
export async function resolvePluginFrameLoader(
  entry: string | readonly string[] = [PLUGIN_FRAME_LOADER_URL, ...PLUGIN_BUNDLE_URLS],
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const urls = typeof entry === "string" ? [entry] : entry;
  await Promise.all(urls.map(async (url) => {
    if (started.has(url)) return;
    started.add(url);
    try {
      const response = await fetchImpl(url);
      const html = response.ok ? await response.text() : "";
      settle(url, isSelfContainedPluginDocument(html) ? { kind: "ready", srcdoc: html } : { kind: "blocked" });
    } catch {
      settle(url, { kind: "blocked" });
    }
  }));
}

export function resetPluginFrameLoaderForTest(): void {
  started.clear();
  states.clear();
  waiters.clear();
}

export function setPluginFrameLoaderForTest(next: PluginFrameLoaderState, url: string = PLUGIN_FRAME_LOADER_URL): void {
  started.add(url);
  settle(url, next);
}
