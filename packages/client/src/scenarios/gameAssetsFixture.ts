import type { StoreApi } from 'zustand/vanilla';
import type { SessionState } from '../store/store.js';
import type { Controller } from '../store/controller.js';
import { bundledPluginRuntime } from '../plugins/bundled/host.js';
import { registerGameCatalogueBridge } from '../plugins/gameCatalogueBridge.js';
import { requirePluginHostRuntime, setPluginHostRuntime } from '../plugins/hostRuntime.js';
import type { CataloguePage } from '@cadre/game-design-plugin/catalogue-model';
export type GameAssetsFixture = { snapshot: CataloguePage; writes: string[]; prepared: number };
declare global { interface Window { __gameAssetsFixture?: GameAssetsFixture } }
/** Real product frame/host; only the daemon file service is replaced in this scenario. */
export function installGameAssetsFixture(store: StoreApi<SessionState>, controller: Controller) {
 registerGameCatalogueBridge(bundledPluginRuntime({store,controller}).catalogue!);
 const previous = requirePluginHostRuntime();
 const rows = [
  { id: 'gardener', name: 'Rooftop gardener', group: 'Characters', kind: 'image', description: 'A small, rain-loving gardener in a moss-green coat. Readable from above.', file: 'assets/gardener.png', state: 'made' },
  { id: 'visitor', name: 'Night visitor', group: 'Characters', kind: 'image', description: 'A wandering moth drawn to warm lanterns. Keep a clear silhouette.', file: null, state: 'missing' },
  { id: 'roof', name: 'Paper rooftops', group: 'The garden', kind: 'model', description: 'Layered rooftops and small water channels; quiet shapes, soft edges.', file: 'assets/roof.glb', state: 'placeholder' },
  { id: 'seeds', name: 'Seed collection', group: 'The garden', kind: 'image', description: 'Six distinct seeds, each with a gentle color and its own shape.', file: null, state: 'missing' },
  { id: 'rain', name: 'Gentle rainfall', group: 'Sound & atmosphere', kind: 'sound', description: 'A close, soft rain loop with no sharp transients. Leave room for UI sounds.', file: 'assets/rain.ogg', state: 'made' },
  { id: 'music', name: 'Evening theme', group: 'Sound & atmosphere', kind: 'music', description: 'A finished, unhurried piano motif. The project explicitly marks this Final.', file: null, state: 'missing', final: true },
 ] as const;
 const snapshot: CataloguePage = { game: '', gameId: 'rain-garden', title: 'Rooftop rain garden', token: 'catalogue-snapshot', offset: 0, next: null, rowCount: rows.length, fileCount: 3,
  rows: rows.map(row => ({ ...row, source: 'needs', key: `need:${row.id}`, make: 'Prepare options before making changes', references: [], final: 'final' in row && row.final, placeholder: row.state === 'placeholder' })),
  files: [{ path: 'assets/gardener.png', kind: 'image', description: 'The player character', assetDescription: 'The player character', assetDescriptionPresent: true, size: 24680, mtime: 1785000000000, version: 'image-1', code: ['src/game.ts'], bindings: ['need:gardener'], usage: 'used', provenance: 'changed' },
   { path: 'assets/roof.glb', kind: 'model', description: 'A blockout for the rooftop', assetDescription: '', assetDescriptionPresent: false, size: 148000, mtime: 1785000000000, version: 'model-1', code: [], bindings: ['need:roof'], usage: 'unused', provenance: 'new' },
   { path: 'assets/rain.ogg', kind: 'sound', description: 'Soft rain loop', assetDescription: '', assetDescriptionPresent: false, size: 78000, mtime: 1785000000000, version: 'sound-1', code: ['src/audio.ts'], bindings: ['need:rain'], usage: 'used', provenance: 'unchanged' }],
  sources: { things: { path: 'data/things.json', version: null, error: null }, needs: { path: 'data/needs.json', version: 'needs-1', error: null }, assets: { path: 'assets.json', version: 'assets-1', error: null } }, warnings: [], baselineVersion: 'baseline-1', fileVersion: 'files-1',
  references: [{ path: 'references/rooftops.png', caption: 'Paper, rain and the spaces between buildings' }], imports: [], trash: [] };
 const state = { snapshot, writes: [] as string[], prepared: 0 }; window.__gameAssetsFixture = state;
 setPluginHostRuntime({ ...previous, async call(identity, method, params) {
  if (new URLSearchParams(window.location.search).has('filmFixture') && identity.pluginId === 'cadre.game-design' && /^(film|catalogue)\./.test(method)) {
   // The browser route drives a real isolated Rust daemon, including its grants and native capture.
   // The surrounding chat/composer remains the deterministic rendered scenario.
   const response=await fetch('/__film-fixture-rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({method,params})});
   if(!response.ok)throw new Error('Native film fixture unavailable.');
   return response.json();
  }
  if (new URLSearchParams(window.location.search).has('rigFixture') && identity.pluginId === 'cadre.game-design' && /^(rig|catalogue)\./.test(method)) {
   // Scenario-only seam: actual packaged service IPC/files are supplied by Playwright.
   // Native authenticated workspace/write authority is explicitly doubled in this seam.
   const response = await fetch('/__rig-fixture-rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({method,params})});
   if (!response.ok) throw new Error('Rig fixture service unavailable.');
   return response.json();
  }
  if (identity.pluginId !== 'cadre.game-design' || !method.startsWith('catalogue.')) return previous.call(identity, method, params);
  const p = (params ?? {}) as Record<string, unknown>;
  try {
   if (p.game && p.game !== 'games/rain') throw new Error('This folder has no adopted game manifest.');
   if (method === 'catalogue.read') return { ok: true, value: structuredClone(snapshot) };
   if (method === 'catalogue.request') {
    if (p.token !== snapshot.token) throw new Error('Refresh this snapshot.');
    const chosen = snapshot.rows.filter(row => (p.keys as string[]).includes(row.key)), excludedFinal = p.mode === 'make' ? chosen.filter(row => row.final).map(row => row.key) : [];
    state.prepared++; return { ok: true, value: { gameId: snapshot.gameId, excludedFinal, text: 'Review these game asset requirements. Preserve original files. Do not spend, upload or generate until I approve.\n\nQuoted project content:\n' + JSON.stringify(chosen.filter(row => !excludedFinal.includes(row.key)), null, 2) } };
   }
   if (method === 'catalogue.edit') {
    const source = p.source as keyof typeof snapshot.sources;
    if (p.expectedVersion !== snapshot.sources[source].version) throw new Error('The catalogue source changed on disk. Keep your draft and refresh.');
    const row = snapshot.rows.find(row => row.id === p.id); if (!row) throw new Error('This fixture edits existing requirements.'); Object.assign(row, p.patch); snapshot.sources[source].version += '-next'; state.writes.push(snapshot.sources[source].path); return { ok: true, value: { saved: true } };
   }
   throw new Error('This scenario has no implementation for this filesystem mutation.');
  } catch (error) { return { ok: false, error: { message: error instanceof Error ? error.message : 'Fixture refusal' } }; }
 } });
}
