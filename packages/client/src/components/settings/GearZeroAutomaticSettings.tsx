import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePlatform } from "../../platform/context.js";
import { useLocalMachineId } from "../../store/localMachine.js";
import { LOCAL_CONTEXT_ID } from "../../store/store.js";
import { pluginHostRuntime } from "../../plugins/hostRuntime.js";
import type { PluginIdentity } from "../../plugins/pluginClient.js";
import { messageResult } from "../../plugins/gearZeroMessageCoins.js";
import { AUTOMATIC_DISABLE, AUTOMATIC_STATUS, enableAutomaticSpending } from "../../plugins/gearZeroAutomatic.js";
type Decision = { id: string; accountId: string; enabled: boolean; retainedEnabled: boolean };
type Status = { supported?: boolean; server: string; decisions: Decision[] };
export function GearZeroAutomaticSettings() {
  const machineId = useLocalMachineId();
  const { hasLocalDaemon } = usePlatform();
  const identity = useMemo(() => machineId ? { machineId, contextId: LOCAL_CONTEXT_ID, pluginId: "cadre.gear-zero-assets", contributionId: "cadre.gear-zero-assets.editor", instanceId: "cadre-settings-auto-coins" } : undefined, [machineId]);
  return hasLocalDaemon && identity ? <AutomaticSpendingControl identity={identity} /> : null;
}
export function AutomaticSpendingControl({ identity }: { identity: PluginIdentity }) {
  const [status,setStatus] = useState<Status>(), [busy,setBusy] = useState(false), [problem,setProblem] = useState("");
  const [environment,setEnvironment]=useState("");
  const active = useRef(false), sequence = useRef(0), abort = useRef(new AbortController());
  useEffect(() => { const c = new AbortController(); abort.current=c; active.current=false; setStatus(undefined); setBusy(false); return () => c.abort(); }, [identity,environment]);
  const refresh = useCallback(async () => {
    const runtime=pluginHostRuntime(), signal=abort.current.signal, request=++sequence.current;
    if (!runtime || signal.aborted) throw new Error("Native Gear Zero Settings are unavailable.");
    let raw: unknown;
    try { raw=await runtime.call(identity,AUTOMATIC_STATUS,environment?{environment}:{}); } catch(error) { if(signal.aborted || request!==sequence.current)return;throw error; }
    if (signal.aborted || request!==sequence.current) return;
    const next=messageResult<Status>(raw);
    if (!next || typeof next.server!=="string" || !Array.isArray(next.decisions)) throw new Error("Native Settings status is unavailable.");
    setStatus(next);
  },[identity,environment]);
  useEffect(() => { void refresh().catch(error=>setProblem(error instanceof Error?error.message:"Settings unavailable.")); },[refresh]);
  const action=async (disable?:Decision) => {
    const runtime=pluginHostRuntime(), signal=abort.current.signal;
    if (!runtime || !status || active.current || signal.aborted) return;
    if (!runtime.canWrite(identity.machineId,undefined,undefined,identity.contextId)) { setProblem("Only this machine’s owner can change automatic spending."); return; }
    active.current=true;setBusy(true);setProblem("");
    try {
      if (disable) messageResult(await runtime.call(identity,AUTOMATIC_DISABLE,{environment:status.server,id:disable.id}));
      else await enableAutomaticSpending(runtime,identity,status.server,signal);
      if (!signal.aborted) await refresh();
    } catch(error) { if (!signal.aborted) setProblem(`${error instanceof Error?error.message:"Settings change failed."} Refresh to inspect the decision before trying again.`); }
    finally { if (!signal.aborted) { active.current=false;setBusy(false); } }
  };
  if(status?.supported===false)return <section aria-label="Gear Zero automatic spending"><h3>Gear Zero automatic spending</h3><p>Automatic spending is available on the local macOS desktop.</p></section>;
  return <section className="mt-6 flex flex-col gap-3 border-t pt-4 text-sm" aria-label="Gear Zero automatic spending">
    <h3 className="font-medium">Gear Zero automatic spending</h3>
    <p>Off by default. Allow chats, builds, Toolbox and game ideas on this machine to spend Gear Zero coins without a total coin limit. Your real account balance and agent tool approvals still apply.</p>
    <p>Account and environment are reviewed before enabling. This choice applies to the current login and survives restarts. Disable here to stop new spending; admitted requests may still charge.</p>
    <label className="flex min-w-0 flex-col gap-1">Spending environment<select className="min-w-0 max-w-full rounded border bg-background text-xs" aria-label="Gear Zero spending environment" value={environment} disabled={busy} onChange={event=>setEnvironment(event.target.value)}><option value="">Configured environment</option>{["https://zero-staging.alayalab.ai","https://gearzero.ai","https://zero.alayalab.ai","http://127.0.0.1:8082"].map(server=><option key={server} value={server}>{server}</option>)}</select></label>
    {status ? <p>Environment: {status.server}</p> : null}
    {status?.decisions.map(d=><div key={d.id} className="flex flex-wrap items-center gap-2"><span className="break-all">{d.accountId}: {d.enabled?"Enabled — no total coin limit":d.retainedEnabled?"Paused for this login":"Off"}</span>{d.retainedEnabled?<button type="button" disabled={busy} onClick={()=>void action(d)}>Disable automatic spending for {d.accountId}</button>:null}</div>)}
    <div className="flex flex-wrap gap-3"><button type="button" disabled={busy || !status} onClick={()=>void action()}>Review unlimited automatic spending</button><button type="button" disabled={busy} onClick={()=>{setProblem("");void refresh().catch(error=>setProblem(error instanceof Error?error.message:"Settings unavailable."));}}>Refresh spending settings</button></div>
    {busy?<p role="status">Waiting for native Settings review…</p>:null}
    {problem?<p role="alert">{problem}</p>:null}
    <p className="text-xs text-muted-foreground">Connect Gear Zero in Asset Library first. Automatic spending applies to generation gateways; library purchases keep their separate review.</p>
  </section>;
}
