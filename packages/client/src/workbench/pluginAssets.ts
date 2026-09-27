/**
 * Package files -- a contribution's frame document, the icon -- read from the machine that holds
 * the package, through whatever source is installed.
 *
 * Two sources exist. In the app it is the engine (`plugins/pluginAssetClient.ts`): a
 * `machine.plugins.asset.read` to the machine the tab names, answered in `plugin.asset.chunk`
 * frames. Under the scenario harness, which has no daemon, it is a `fetch` of the dev server's
 * `/plugin-frames/<id>/<path>` copy of each built package (`scenarios/main.tsx`). Everything above
 * this seam -- the pane building a frame, the sidebar drawing an icon -- reads through
 * {@link readPluginAsset} and never learns which one answered.
 *
 * Cached for the page's life by (machine, plugin, version, path). The version is in the key on
 * purpose: a package directory never changes under one version, so a re-read of the same version
 * can only return the same bytes, while an upgrade the roster reports as a new version must not be
 * served the old document. A failure is evicted, so the next read retries rather than replaying
 * the refusal.
 */
export interface PluginAssetSource {
  read(machineId: string, pluginId: string, path: string): Promise<Uint8Array>;
}

/** Thrown by a read before any source was installed -- a boot-order bug, not a machine's answer. */
export const PLUGIN_ASSET_SOURCE_MISSING = "no plugin asset source is installed";

let source: PluginAssetSource | undefined;
const cache = new Map<string, Promise<Uint8Array>>();

/**
 * Install the source every read goes through, dropping whatever the previous one answered: a new
 * source may be a new connection, and so a new set of machines. The returned uninstaller clears the
 * seam only if this source is still the one installed, so a stale teardown never removes its
 * successor.
 */
export function setPluginAssetSource(next: PluginAssetSource | undefined): () => void {
  source = next;
  cache.clear();
  return () => {
    if (source !== next) return;
    source = undefined;
    cache.clear();
  };
}

/** The bytes of one package file, from the cache or the installed source. */
export function readPluginAsset(machineId: string, pluginId: string, version: string, path: string): Promise<Uint8Array> {
  // NUL-separated: none of the four parts can contain it, so no two tuples share a key.
  const key = `${machineId}\u0000${pluginId}\u0000${version}\u0000${path}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const active = source;
  if (!active) return Promise.reject(new Error(PLUGIN_ASSET_SOURCE_MISSING));
  const pending = active.read(machineId, pluginId, path).catch((error: unknown) => {
    // Evict only *this* entry: a source swap has already cleared the cache and a successor may have
    // filled the key since, and a stale rejection must not take the live answer down with it.
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  });
  cache.set(key, pending);
  return pending;
}

/** {@link readPluginAsset}, decoded as UTF-8 -- a frame document, an SVG icon. */
export async function readPluginAssetText(machineId: string, pluginId: string, version: string, path: string): Promise<string> {
  return new TextDecoder().decode(await readPluginAsset(machineId, pluginId, version, path));
}

export function resetPluginAssetsForTest(): void {
  source = undefined;
  cache.clear();
}
