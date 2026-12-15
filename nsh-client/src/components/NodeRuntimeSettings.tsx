import { cleanup, effect, signal, Text, untracked, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { Input } from "../ui/Input";
import { TOOLTIP_CLASS } from "../ui/tokens";
import { MachineNodeResult, type MachineNodeResultMsg } from "../../../packages/protocol/src/node-runtime";
import {
  bundledAction, NODE_SOURCES, nodeSourceStates, samePath, selectedNodeSource, type NodeSource,
} from "../../../packages/client/src/components/settings/nodeSource";
import { settings } from "../../../packages/client/src/i18n/catalogs/en/settings";
import type { KaxStore } from "../store";
import type { MachineSettingsRequest } from "../types";
import { RemoteFolderPicker } from "./pages/RemoteFolderPicker";

const t=settings.connection;
const q=settings.quickSetup;
const button="rounded-md border border-input px-3 h-8 justify-center hover:bg-accent disabled:opacity-40";
const labels={system:t.nodeSystemTitle, custom:t.nodeCustomTitle, bundled:t.nodeBundledTitle};
const hints={system:t.nodeSystemHint, custom:t.nodeCustomHint, bundled:t.nodeBundledHint};
type Action="read"|"write"|"install";

export function NodeRuntimeSettings(props:{store:KaxStore;request:MachineSettingsRequest;
  onChange?:(value:MachineNodeResultMsg["resolution"]|undefined,busy:boolean)=>void}) {
  const store=props.store;
  const req=props.request;
  const origin=req.relay?"relay":"local";
  const remote=()=>store.remoteMachines().find(m=>m.machineId===req.machineId && m.online);
  const target=()=>{
    if (req.relay) {
      if (req.relay.url===store.relayUrl() && req.relay.accountId===store.relayAccountId() &&
          store.relayState()==="connected") return remote()?.machineId;
    } else if (store.connectionState()==="connected") {
      const id=store.daemonInfo()?.machineId;
      if (id && (req.machineId==="local" || req.machineId===id)) return id;
    }
  };
  const style=()=>{
    const pathStyle=req.relay?remote()?.pathStyle:undefined;
    return pathStyle==="windows" || pathStyle==="posix"?pathStyle:undefined;
  };
  const canEdit=()=>origin==="local" || store.shared.manageable().has(req.machineId);
  const snapshot=signal<MachineNodeResultMsg|null>(null);
  const resolution=()=>snapshot()!.resolution;
  const draft=signal<string|null>(null);
  const editing=signal(false);
  const busy=signal<Action|null>(null);
  effect(()=>props.onChange?.(snapshot()?.resolution,!!busy()));
  const pending=signal<NodeSource|null>(null);
  const error=signal("");
  const notice=signal("");
  const browsing=signal(false);
  const locked=()=>!canEdit() || !!busy() || !target() || !snapshot()?.version.trim();
  const stored=()=>selectedNodeSource(resolution(),style());
  const selected=()=>pending() ?? (editing()?"custom":stored());
  const path=()=>draft() ?? (stored()==="custom"?resolution().configured!.path:resolution().system?.path ?? "");
  let job:{id:string;machine:string;action:Action;timer:ReturnType<typeof setTimeout>}|undefined;
  let generation=0;
  let refreshAfterReply=false;
  function finish() {
    if (job) clearTimeout(job.timer);
    job=undefined;
    busy.set(null);
    pending.set(null);
  }
  function fail(message:string) {
    const refresh=job?.action!=="read";
    refreshAfterReply=false;
    finish();
    error.set(message);
    if (refresh) send("read",undefined,true);
  }
  function send(action:Action,source?:NodeSource,preserveError=false) {
    const machine=target();
    if (!machine || job || (action!=="read" && locked())) return;
    if (action==="install" && (snapshot()?.installing || !bundledAction(resolution()))) return;
    const value=source==="custom"?path().trim():source==="bundled"?resolution().managed?.path:null;
    if (action==="write" && (!source || (source!=="system" && !value))) return;
    if (!preserveError) {error.set("");notice.set("");}
    busy.set(action);
    pending.set(source??null);
    try {
      const id=store.machineNode(origin,machine,action,value??null,action==="write"?snapshot()!.version:null);
      const timer=setTimeout(()=>fail("The machine did not respond."),action==="install"?300000:20000);
      job={id,machine,action,timer};
    } catch (err) {
      fail(err instanceof Error?err.message:String(err));
    }
  }
  cleanup(store.watchMachineNode((from,msg)=>{
    const id=target();
    if (!id || from!==origin || (origin==="relay" && id!==msg.sourceMachineId)) return;
    if (msg.type==="machine.node.result" && msg.machineId!==id) return;
    if (msg.type==="machine.node.result" && msg.requestId===undefined) {
      // The broadcast contains the full versioned snapshot. Never use it as
      // confirmation; if a reply could overwrite it, recheck after settlement.
      const update=MachineNodeResult.safeParse(msg);
      if (!update.success || !update.data.version.trim()) return;
      if (job) refreshAfterReply=true;
      else if (snapshot()) snapshot.set(update.data);
      return;
    }
    if (!job || job.machine!==id || job.id!==msg.requestId) return;
    const event=msg.event as {kind?:string;data?:{message?:string}}|undefined;
    if (msg.type==="session.event" && event?.kind==="error") {
      fail(event.data?.message || "The machine refused the runtime request.");
      return;
    }
    const result=MachineNodeResult.safeParse(msg);
    if (!result.success || !result.data.version.trim()) return fail("Invalid Node.js runtime response.");
    const action=job.action;
    finish();
    snapshot.set(result.data);
    if (action==="write") {editing.set(false);draft.set(null);}
    if (action==="install" && !result.data.installing) {
      const managed=resolution().managed;
      if (managed) notice.set(t.nodeDownloaded.replace("{{version}}",managed.version));
      else error.set(t.nodeNotFound);
    }
    if (refreshAfterReply) {
      refreshAfterReply=false;
      send("read",undefined,true);
    }
  }));
  let previous:string|undefined;
  effect(()=>{
    const id=target();
    if (previous===id) return;
    previous=id;
    generation++;
    refreshAfterReply=false;
    finish();
    snapshot.set(null);
    editing.set(false);
    draft.set(null);
    browsing.set(false);
    error.set("");
    notice.set("");
    if (id) untracked(()=>send("read"));
  });
  cleanup(()=>{generation++;finish();});
  effect(()=>{if (!canEdit()) browsing.set(false);});

  function edit(value:string) {
    draft.set(value);
    editing.set(true);
    error.set("");
    notice.set("");
  }
  async function browse() {
    if (locked() || browsing()) return;
    browsing.set(true);
    if (req.relay) return;
    const ticket=generation;
    try {
      const file=await store.browseExecutable();
      if (file && ticket===generation && canEdit() && target()) edit(file);
    } catch (err) {
      if (ticket===generation) error.set(String(err));
    } finally {if (ticket===generation) browsing.set(false);}
  }
  function status() {
    const r=resolution();
    const value=path().trim();
    const matches=r.configured && samePath(value,r.configured.path,style());
    const known=[r.node,r.system,r.managed].find(n=>n && samePath(value,n.path,style()));
    const custom=selected()==="custom";
    const node=custom?(matches?r.configured:known):selected()==="bundled"?r.managed:
      pending()==="system"?r.system:r.node;
    const unchecked=custom && !matches && !known;
    const diagnostics=nodeSourceStates(r,style()).flatMap(row=>
      row.reason && (row.source!=="custom" || matches)?[row.reason]:[]);
    if (node?.version && Number(node.version.split(".")[0])<r.minimumMajor)
      diagnostics.unshift(q.runtimeTooOld.replace("{{current}}",node.version).replace("{{minimum}}",String(r.minimumMajor)));
    return {
      status:unchecked?q.runtimeUnchecked:node?.version?q.available:q.runtimeUnavailable,
      version:node?.version??"—",
      executable:(custom?value:node?.path)||"—",
      message:error() || notice() || diagnostics.join(" ") || (!unchecked && !node?t.nodeNotFound:""),
    };
  }
  function choose(source:NodeSource) {
    if (locked()) return;
    if (source==="custom") return edit(path());
    if (stored()!==source) return send("write",source);
    editing.set(false);
    draft.set(null);
    error.set("");
    notice.set("");
  }
  const installing=()=>busy()==="install" || !!snapshot()?.installing;
  const row=(source:NodeSource)=>nodeSourceStates(resolution(),style()).find(r=>r.source===source)!;
  function detail(source:NodeSource) {
    const found=row(source).located;
    if (found) return "v"+found.version+" · "+found.path;
    return source==="bundled"?t.nodeBundledAbsent.replace("{{version}}",resolution().managedVersion):hints[source];
  }
  return <View testID="node-runtime-settings" class="gap-3">
    {!snapshot()?<>
      <Text class="text-xs text-muted-foreground">{t.nodeHint}</Text>
      {!target()?<Text class="text-xs text-muted-foreground">{req.relay?"Reconnect to this machine to check Node.js.":t.nodeNoEngine}</Text>:
        error()?<>
          <Text role="alert" class="text-xs text-destructive">{t.nodeReadFailed.replace("{{message}}",()=>error())}</Text>
          <Button testID="node-retry" class={button+" self-start"} onPress={()=>send("read")}>
            <Text class="text-xs text-foreground">{t.nodeRetry}</Text>
          </Button>
        </>:<Text class="text-xs text-muted-foreground">{t.nodeChecking}</Text>}
    </>:<>
      {!canEdit()?<Text class="text-xs text-muted-foreground">{t.nodeManageDenied}</Text>:null}
      <View class="gap-1">
        {(["status","version","executable"] as const).map(key=><View class="flex-row gap-4 items-center">
          <Text class="w-28 text-xs text-muted-foreground">{key==="status"?q.runtimeStatus:q[key]}</Text>
          <Text class="text-xs text-foreground flex-1 font-mono">{status()[key]}</Text>
        </View>)}
        <Text role={error()?"alert":undefined} accessibilityLiveRegion="polite" class={notice()?"text-xs text-muted-foreground":"text-xs text-destructive"}>{status().message}</Text>
      </View>
      <View class="gap-1" role="radiogroup" accessibilityLabel={t.nodeSourceAria}>
        {NODE_SOURCES.map(source=><View class="gap-1">
          <View class="flex-row items-center gap-2">
            <Button testID={"node-"+source} role="radio" accessibilityState={{checked:selected()===source}}
              accessibilityLabel={labels[source]} disabled={locked() || !row(source).selectable}
              tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{hints[source]+(row(source).located?" "+row(source).located!.path:"")}</Text></Tooltip>}
              class={"flex-1 min-w-0 flex-row items-center gap-2 p-2 rounded-md hover:bg-accent disabled:opacity-50 "+
                (selected()===source?"bg-row-selected":"")} onPress={()=>choose(source)}>
              <Text class="text-sm text-foreground">{selected()===source?"◉":"○"}</Text>
              <View class="flex-1 min-w-0 gap-1">
                <Text class="text-xs text-foreground font-medium">{labels[source]}</Text>
                <Text class="text-xs text-muted-foreground truncate">{detail(source)}</Text>
              </View>
            </Button>
            {source==="bundled" && bundledAction(resolution())?
              <Button testID="node-install" class={button} accessibilityLabel={t.nodeDownloadAria} disabled={locked() || installing()}
                onPress={()=>send("install")}><Text class="text-xs text-foreground">{installing()?t.nodeDownloadingCompact:
                  bundledAction(resolution())==="update"?t.nodeUpdateCompact:t.nodeDownloadCompact}</Text></Button>:null}
          </View>
          {source==="custom" && selected()==="custom"?<View class="flex-row gap-2 items-center flex-wrap">
            <Input testID="node-path" class="flex-1 min-w-32 rounded-md border border-input h-8 px-2 text-xs font-mono text-foreground"
              value={path()} accessibilityLabel={t.nodePathAria} placeholder={t.nodePathPlaceholder} disabled={locked()}
              onChange={e=>edit(e.value)} onSubmit={()=>send("write","custom")}/>
            <Button testID="node-browse" class={button} accessibilityLabel={t.nodeBrowseAria} disabled={locked() || browsing()}
              onPress={()=>void browse()}><Text class="text-xs text-foreground">{t.nodeBrowse}</Text></Button>
            <Button testID="node-save" class={button} accessibilityLabel={t.nodePathSaveAria} disabled={locked() || !path().trim()}
              onPress={()=>send("write","custom")}><Text class="text-xs text-foreground">{t.nodePathSave}</Text></Button>
          </View>:null}
        </View>)}
      </View>
    </>}
    {req.relay && browsing() && target() && remote() && canEdit()?<RemoteFolderPicker file target={{store,machine:remote()!}} initial=""
      select={value=>{browsing.set(false);if (canEdit() && target()) edit(value);}} cancel={()=>browsing.set(false)}/>:null}
  </View>;
}
