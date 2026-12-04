import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { pluginHostRuntime } from '../plugins/hostRuntime.js';
import { blenderValue, isBlenderEvidenceUnsupported, readBlenderSaveFeed, type BlenderSaveRow } from '../plugins/blenderSaveFeed.js';
import { runBlenderSaveAction } from '../plugins/blenderToolsBridge.js';
import type { PluginMachineBridgeIdentity } from '../workbench/pluginBridge.js';
import { machinePlugin, onMachinePluginsChanged } from '../workbench/pluginRegistry.js';

type Receipt = { id: string; inspection?: string; bindingActive?: boolean; status: string; gameId: string; sha256: string; importedPath?: string; importedIntegrity?: string; report: { editor?: { id: string; thing: string; sourcePath: string; sourceVersion: string; savedVersion: string; gameId: string }; saveEventId?: string; [key: string]: unknown } };
type Model = { gameId: string; path: string; version: string; thingsVersion: string | null; things: { id: string; file: string | null; final: boolean }[] };
const failure = (error: unknown) => error instanceof Error ? error.message : 'Blender action failed. Inspect retained recovery before retrying.';

/** Local editor evidence inside the scroll area; it never becomes agent/vendor input. */
export function BlenderSaveCards({ machineId, sessionId, workspacePath, contextId, writable }: { machineId: string; sessionId: string; workspacePath: string; contextId: string; writable: boolean }) {
  const enabled = useSyncExternalStore(onMachinePluginsChanged, () => machinePlugin(machineId, 'cadre.3d-previewer')?.enabled === true, () => false);
  const identity = useMemo<PluginMachineBridgeIdentity>(() => ({ machineId, sessionId, workspacePath, contextId, pluginId: 'cadre.3d-previewer', contributionId: 'cadre.3d-previewer.editor', instanceId: `blender-saves:${sessionId}` }), [machineId, sessionId, workspacePath, contextId]);
  const [rows, setRows] = useState<BlenderSaveRow[]>([]), [older, setOlder] = useState(0), [receipts, setReceipts] = useState<Receipt[]>([]);
  const [notice, setNotice] = useState(''), [feedNotice, setFeedNotice] = useState(''), [busy, setBusy] = useState(false), [visible, setVisible] = useState(40);
  const [restored, setRestored] = useState<ReadonlySet<string>>(new Set()), [exportInspected, setExportInspected] = useState<ReadonlySet<string>>(new Set());
  const [inspected, setInspected] = useState<ReadonlyMap<string, string>>(new Map());
  const runtime = pluginHostRuntime();
  const subscribeAuthorization = useMemo(() => (notify: () => void) => runtime?.onAnchorStateChanged?.(notify) ?? (() => {}), [runtime]);
  const authorized = useSyncExternalStore(subscribeAuthorization, () => Boolean(runtime && writable && (!runtime.currentContextId || runtime.currentContextId() === contextId) && runtime.canWrite(machineId, sessionId, workspacePath, contextId)), () => false);
  const [lifetime, setLifetime] = useState<AbortController>();
  useEffect(() => {
    const abort = new AbortController(); setLifetime(abort); setBusy(false); setRows([]); setOlder(0); setReceipts([]); setNotice(''); setFeedNotice(''); setRestored(new Set()); setInspected(new Map()); setExportInspected(new Set()); setVisible(40);
    if (!runtime || !enabled || !authorized) return () => abort.abort();
    let pending = false;
    let unsupported = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopPolling = () => {
      unsupported = true;
      abort.abort();
      if (timer !== undefined) { clearInterval(timer); timer = undefined; }
    };
    const current = () => !abort.signal.aborted && (!runtime.currentContextId || runtime.currentContextId() === contextId) && runtime.canWrite(machineId, sessionId, workspacePath, contextId);
    const refresh = async () => {
      if (pending || unsupported || !current()) return;
      pending = true;
      try {
        const feed = await readBlenderSaveFeed(runtime, identity, abort.signal);
        const history = blenderValue<{ receipts: Receipt[] }>(await runtime.call(identity, 'blender.history', {}));
        if (current()) { setRows(old => JSON.stringify(old) === JSON.stringify(feed.rows) ? old : feed.rows); setOlder(feed.older); setReceipts(history.receipts); setFeedNotice(''); }
      } catch (error) {
        if (!current()) return;
        if (isBlenderEvidenceUnsupported(error)) {
          stopPolling();
          setRows([]); setOlder(0); setReceipts([]); setFeedNotice(''); setNotice('');
          return;
        }
        setFeedNotice(failure(error));
      } finally { pending = false; }
    };
    timer = setInterval(() => { void refresh(); }, 2500);
    void refresh();
    return () => { abort.abort(); stopPolling(); };
  }, [identity, enabled, authorized, runtime, contextId, machineId, sessionId, workspacePath]);
  const notices = [notice, feedNotice && feedNotice !== notice ? feedNotice : ''].filter(Boolean);
  if (!enabled || (!rows.length && !notices.length)) return null;
  const current = () => {
    if (!runtime || !lifetime || lifetime.signal.aborted || !authorized || (runtime.currentContextId && runtime.currentContextId() !== contextId) || !runtime.canWrite(machineId, sessionId, workspacePath, contextId)) throw new Error('The original Blender chat or its permission changed.');
  };
  const action = (run: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setNotice('');
    void run().catch(error => { if (!lifetime?.signal.aborted) setNotice(failure(error)); }).finally(() => { if (!lifetime?.signal.aborted) setBusy(false); });
  };
  const call = async (method: string, params: unknown) => {
    current();
    const answer = blenderValue<unknown>(await runBlenderSaveAction(identity, method, params, lifetime!.signal));
    current(); return answer;
  };
  const refresh = async () => {
    current(); const feed = await readBlenderSaveFeed(runtime!, identity, lifetime!.signal);
    const history = blenderValue<{ receipts: Receipt[] }>(await runtime!.call(identity, 'blender.history', {}));
    current(); setRows(feed.rows); setOlder(feed.older); setReceipts(history.receipts); setFeedNotice('');
  };
  const inspectModel = async (row: BlenderSaveRow) => {
    current();
    const model = blenderValue<Model>(await runtime!.call({ ...identity, pluginId: 'cadre.game-design', contributionId: 'cadre.game-design.assets' }, 'model.read', { path: row.editor.sourcePath }));
    current();
    if (model.gameId !== row.editor.gameId || model.path !== row.editor.sourcePath || model.version !== row.editor.sourceVersion || !model.things.some(thing => thing.id === row.editor.thing && thing.file === model.path && !thing.final)) throw new Error('The original model or non-Final thing changed. Inspect the game conflict in 3D Asset Studio.');
    return model;
  };
  const buttonClass = 'rounded border px-2 py-1 text-xs disabled:opacity-50';
  return <section aria-label="Blender save evidence" className="mx-auto w-full max-w-3xl space-y-3 px-4 py-3">
    <p className="text-xs text-muted-foreground">Local Blender save evidence · {rows.length} retained{older ? ` · ${older} older observations no longer retained` : ''}. Each new card keeps an owner-only byte snapshot for explicit review; older cards may have no snapshot.</p>
    {rows.slice(-visible).map(row => {
      const { editor, save } = row;
      const receipt = receipts.find(item => item.id === save.resultId && item.gameId === editor.gameId && (!item.report?.saveEventId || item.report.saveEventId === save.id));
      const matches = receipt?.report?.editor?.id === editor.id && receipt.report.saveEventId === save.id;
      const fingerprint = JSON.stringify(receipt ?? null);
      const outcomeInspected = inspected.get(save.id) === fingerprint;
      const params = { id: editor.id, saveId: save.id, expectedGameId: editor.gameId };
      return <article key={save.id} aria-label={`Blender save ${save.revision} for ${editor.thing}`} className="space-y-2 rounded-lg border bg-muted/20 p-3 text-sm">
        <div className="flex flex-wrap justify-between gap-2"><strong>{editor.thing} · Blender save {save.revision}</strong><time dateTime={new Date(save.at * 1000).toISOString()} className="text-xs text-muted-foreground">{new Date(save.at * 1000).toLocaleString()}</time></div>
        <p className="break-all text-xs">{editor.sourcePath} · {save.status === 'completed' ? `review closed (${save.closedResultStatus})` : save.status}</p>
        <details><summary className="cursor-pointer text-xs">Save and current document digests</summary><p className="break-all text-xs">Observed save {save.revision}: {save.version}<br />Current retained revision {editor.revision}: {editor.savedVersion}{save.reviewedVersion ? <><br />Document captured for this review: {save.reviewedVersion}</> : null}</p></details>
        {!row.available && <p>Retained document unavailable. Inspect editor recovery in 3D Asset Studio.</p>}
        {row.snapshotAvailable === false && <p>This older save has no retained Blender snapshot. It remains dismissible; review is available only when its bytes still match the current document.</p>}
        {save.status === 'waiting' && <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass} disabled={busy || !authorized || !row.available} onClick={() => action(async () => {
            await inspectModel(row);
            const discovery = blenderValue<{ selected: { executable: string; available: boolean; changed: boolean } | null }>(await runtime!.call(identity, 'blender.program.discover', {})); current();
            if (!discovery.selected?.available || discovery.selected.changed) throw new Error('Choose and check a Blender program in 3D Asset Studio first.');
            const result = await call('blender.editor.export', { ...params, path: editor.sourcePath, expectedVersion: editor.sourceVersion, expectedSavedVersion: save.version, thing: editor.thing, executable: discovery.selected.executable }) as { id: string };
            setRestored(old => new Set([...old, result.id])); await refresh();
          })}>Review current retained document</button>
          <button type="button" className={buttonClass} disabled={busy || !authorized} onClick={() => action(async () => { await call('blender.editor.dismissSave', params); await refresh(); })}>Not now</button>
        </div>}
        {save.resultId && <div className="space-y-2">
          <p className="break-all text-xs">Export {save.resultId} · {receipt?.status ?? 'receipt unavailable'}{receipt?.importedPath ? ` · imported asset ${receipt.importedPath} (${receipt.importedIntegrity})` : ''}</p>
          {matches && <details onToggle={event => { if (event.currentTarget.open) setExportInspected(old => new Set([...old, save.id])); }}><summary className="cursor-pointer text-xs">Inspect export and recovery report</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(receipt.report, null, 2)}</pre></details>}
          {matches && receipt.status === 'ready' && save.status !== 'completed' && <div className="flex flex-wrap gap-2">
            {!restored.has(receipt.id) ? <button type="button" className={buttonClass} disabled={busy || !authorized} onClick={() => action(async () => { await call('blender.restore', { id: receipt.id, expectedGameId: editor.gameId }); setRestored(old => new Set([...old, receipt.id])); await refresh(); })}>Restore reviewed export</button> : <button type="button" className={buttonClass} disabled={busy || !authorized || !exportInspected.has(save.id)} onClick={() => action(async () => {
              const model = await inspectModel(row), reviewed = receipt.report.editor!;
              const result = blenderValue<{ bound: boolean; path: string; bindError?: string }>(await runBlenderSaveAction(identity, 'blender.putBack', { id: receipt.id, expectedGameId: editor.gameId, expectedThingsVersion: model.thingsVersion, review: { thing: reviewed.thing, sourcePath: reviewed.sourcePath, sourceVersion: reviewed.sourceVersion, savedVersion: reviewed.savedVersion, resultSha256: receipt.sha256 } }, lifetime!.signal));
              if (lifetime!.signal.aborted) return;
              setNotice(result.bound ? `Reviewed edits put back: ${result.path}. Inspect the receipt before closing this review.` : `Imported asset kept at ${result.path}; game binding needs inspection: ${result.bindError}`); await refresh();
            })}>Put reviewed edits back</button>}
          </div>}
          {['reviewing', 'reviewed'].includes(save.status) && <>
            <label className="flex items-start gap-2 text-xs"><input type="checkbox" checked={outcomeInspected} onChange={event => setInspected(old => { const next = new Map(old); if (event.target.checked) next.set(save.id, fingerprint); else next.delete(save.id); return next; })} />I inspected this export/import receipt and any possible game binding.</label>
            <button type="button" className={buttonClass} disabled={busy || !authorized || !outcomeInspected || receipt?.bindingActive || ['running', 'importing'].includes(receipt?.status ?? '')} onClick={() => action(async () => { const history = blenderValue<{ receipts: Receipt[] }>(await runtime!.call(identity, 'blender.history', {})); current(); const fresh = history.receipts.find(item => item.id === save.resultId); if (JSON.stringify(fresh ?? null) !== inspected.get(save.id)) { setReceipts(history.receipts); throw new Error('The receipt changed. Inspect its current outcome before closing.'); } await call('blender.editor.closeSave', { ...params, resultId: save.resultId, expectedResultStatus: fresh?.status ?? 'missing-receipt', expectedInspection: fresh?.inspection ?? 'missing-receipt' }); await refresh(); })}>Close inspected review</button>
          </>}
        </div>}
      </article>;
    })}
    {rows.length > visible && <button type="button" className={buttonClass} onClick={() => setVisible(value => value + 40)}>Show 40 earlier saves</button>}
    {notices.length > 0 && <div role="status" className="space-y-1 break-words text-xs">{notices.map((text, index) => <p key={index}>{text}</p>)}</div>}
  </section>;
}
