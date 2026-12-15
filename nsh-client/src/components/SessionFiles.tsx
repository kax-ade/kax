import { cleanup, computed, effect, keymap, localeSettings, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
import { resolveLocale } from "../../../packages/client/src/i18n/locale";
import { workspace as en } from "../../../packages/client/src/i18n/catalogs/en/workspace";
import { workspace as ja } from "../../../packages/client/src/i18n/catalogs/ja/workspace";
import { workspace as zh } from "../../../packages/client/src/i18n/catalogs/zh-CN/workspace";
import { pluginTabState } from "../../../packages/client/src/workbench/pluginRestore";
import { REMOTE_FILES_ID } from "../../../packages/client/src/plugins/remoteFilesEditor";
import { Button } from "nsh/base";
import { Input } from "../ui/Input";
import { isUnderRoot, normalizePath } from "../../../packages/protocol/src/paths";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../store";
import type { FsEntry } from "../types";
import type { ReferenceTab } from "../workspace";
import { Icon } from "../ui/icons";

type Props={store:KaxStore;tab:Extract<ReferenceTab,{kind:"files"}>};
const t=session.sessionHeader;

export function SessionFiles(props:Props) {
  return <View class="flex-1">
    {props.store.filesAvailable(props.tab)?<Browser store={props.store} tab={props.tab}/>:
      <FilesPlaceholder store={props.store} tab={props.tab}/>}
  </View>;
}

function FilesPlaceholder(props:Props) {
  const store=props.store;
  const catalog=()=>({en,ja,"zh-CN":zh})[resolveLocale(store.settings().locale,localeSettings().languages)];
  const copy=()=>catalog().pluginTab;
  const host=()=>props.tab.origin==="local"?store.daemonInfo()?.machineId || "local":props.tab.machineId;
  const state=computed(()=>{
    const tab=props.tab;
    const id=host();
    const known=tab.origin==="local" || store.remoteMachines().some(m=>m.machineId===id);
    const rows=store.machinePlugins()[id];
    const chat=tab.sessionId && store.sessions().find(s=>s.sessionId===tab.sessionId &&
      s.origin===tab.origin && s.machineId===tab.machineId);
    return pluginTabState({
      installed:!!store.settings().installedPlugins?.includes(REMOTE_FILES_ID),
      level:tab.sessionId?"session":"project",
      machine:!known?"unknown":store.searchOffline(tab.origin,id)?"offline":"online",
      roster:!Array.isArray(rows)?"unknown":store.filesEditor(id)?"enabled":"disabled",
      session:!tab.sessionId?"none":!chat?"unknown":
        chat.state==="dead" && chat.parentSessionId!==undefined?"ended":"present",
      hasDocument:true,
    });
  });
  const reason=()=>{const s=state();return s.kind==="live"?null:s.reason;};
  const message=()=>{
    const c=copy();
    const template=reason()==="machine-unknown"?c.waitingMachineUnknown:
      reason()==="machine-offline"?c.waitingMachineOffline:
      reason()==="roster-pending"?c.waitingRoster:
      reason()==="session-unknown"?c.waitingSession:
      reason()==="session-ended"?c.goneSessionEnded:
      reason()==="disabled"?c.goneDisabled:
      reason()==="not-installed"?c.goneNotInstalled:catalog().pluginStore.refusedNoProject;
    return template.replace("{{plugin}}",()=>props.tab.title)
      .replace("{{machine}}",()=>store.machineDisplayName(host(),props.tab.origin));
  };
  const showStore=()=>reason()==="disabled" || reason()==="not-installed";
  const reopenFailed=signal(false);
  effect(()=>{
    // A reused placeholder must not carry a previous tab's failure.
    void props.tab.id;
    reason();
    reopenFailed.set(false);
  });
  const canReopen=()=>store.canReopenFiles(props.tab) && (reason()==="session-unknown" || reason()==="session-ended") &&
    (store.filesEditor(host())?.scope?.min ?? "project")==="project";
  return <View class="flex-1 items-center justify-center p-6 gap-3">
    <Text role={state().kind==="waiting"?"text":"alert"} accessibilityLiveRegion={state().kind==="waiting"?"polite":"assertive"}
      class="text-sm text-muted-foreground">{message()}</Text>
    {canReopen() && reopenFailed()?<Text class="text-sm text-destructive" role="alert">
      {catalog().pluginSidebar.openFailed}
    </Text>:null}
    <View class="flex-row gap-2 flex-wrap">
      {canReopen()?<Button testID="files-reopen" class="max-w-full rounded-md px-3 py-1.5 border border-border hover:bg-row-hover"
        onPress={()=>{if (canReopen()) reopenFailed.set(!store.reopenProjectFiles(props.tab));}}>
        <Text class="text-sm text-foreground">{copy().reopenForProject.replace("{{directory}}",()=>props.tab.root)}</Text>
      </Button>:null}
      {showStore()?<Button testID="files-store" class="rounded-md px-3 py-1.5 border border-border hover:bg-row-hover"
        onPress={()=>{if (showStore()) store.showFilesStore(host());}}>
        <Text class="text-sm text-foreground">{copy().openStore}</Text>
      </Button>:null}
      <Button testID="files-close" class="rounded-md px-3 py-1.5 hover:bg-row-hover" onPress={()=>store.closeTab(props.tab.id)}>
        <Text class="text-sm text-foreground">{copy().close}</Text>
      </Button>
    </View>
  </View>;
}

function size(bytes:number|undefined) {
  if (bytes===undefined) return "";
  if (bytes<1024) return bytes+" B";
  if (bytes<1024**2) return Math.round(bytes/1024)+" KB";
  if (bytes<1024**3) return (bytes/1024**2).toFixed(1)+" MB";
  return (bytes/1024**3).toFixed(1)+" GB";
}

function Browser(props:Props) {
  const {store,tab}=props;
  const {root,origin,machineId,windows}=tab;
  const path=signal(root);
  const parent=signal("");
  const busy=signal(false);
  const error=signal("");
  const openFailed=signal(false);
  const truncated=signal(false);
  const entries=signal<FsEntry[]>([]);
  const query=signal("");
  const selected=signal("");
  const sort=signal("Name");
  const grid=signal(false);
  const visible=computed(()=>entries().filter(e=>e.name.toLowerCase().includes(query().toLowerCase())).sort((a,b)=>{
    if (a.isDir!==b.isDir) return a.isDir?-1:1;
    if (sort()==="Size") return (b.size??-1)-(a.size??-1);
    if (sort()==="Modified") return (b.mtime??-1)-(a.mtime??-1);
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  }));
  // Advisory navigation bounds. The daemon still authorizes every read.
  const key=(p:string)=>normalizePath(windows?p.toLowerCase():p);
  const inside=(p:string)=>!!p && isUnderRoot(key(root),key(p));
  const atRoot=()=>key(path())===key(root);
  let version=0;
  let disposed=false;
  cleanup(()=>{disposed=true;version++;});
  const active=()=>!disposed && store.filesAvailable(tab) && store.activeReferenceTab()?.id===tab.id;
  async function list(next:string,refresh=false) {
    if (!active() || !inside(next)) return;
    const ticket=++version;
    const previous=path();
    const fallback=refresh?parent():key(previous)!==key(next) && isUnderRoot(key(previous),key(next))?previous:"";
    busy.set(true);
    path.set(next);
    if (!refresh) query.set("");
    parent.set(fallback);
    error.set("");
    openFailed.set(false);
    selected.set("");
    entries.set([]);
    truncated.set(false);
    try {
      const answer=await store.browseRemote(machineId,next,origin);
      if (ticket!==version || !active()) return;
      const current=answer.path??next;
      if (!inside(current)) throw Error(t.filesUnavailable);
      path.set(current);
      const up=answer.parent;
      parent.set(!atRoot() && up && inside(up) && isUnderRoot(key(up),key(current)) && key(up)!==key(current)?up:"");
      entries.set((answer.entries??[]).filter(e=>inside(e.path)));
      truncated.set(!!answer.truncated);
    } catch (cause) {
      if (ticket===version && active()) error.set(cause instanceof Error?cause.message:String(cause));
    } finally {if (ticket===version) busy.set(false);}
  }
  untracked(()=>void list(root));
  function activate(entry:FsEntry) {
    if (!active() || busy() || !visible().includes(entry)) return;
    if (entry.isDir) void list(entry.path);
    else {
      openFailed.set(false);
      void store.openFileInReference(entry.path,undefined,origin,machineId).catch(()=>{
        if (active()) openFailed.set(true);
      });
    }
  }
  const refs=new Map<string,ViewRef>();
  const focused=signal<FsEntry|null>(null);
  effect(()=>{
    const row=focused();
    const rows=visible();
    if (!row || !rows.includes(row)) return;
    const move=(index:number)=>{
      const next=rows[index];
      if (!next) return;
      selected.set(next.path);
      refs.get(next.path)?.focus();
      refs.get(next.path)?.reveal({vertical:"nearest",animated:false});
    };
    const prev=()=>move(rows.indexOf(row)-1);
    const next=()=>move(rows.indexOf(row)+1);
    return keymap.bind({up:prev,left:prev,down:next,right:next,home:()=>move(0),end:()=>move(rows.length-1),
      enter:()=>activate(row)},{when:"notEditing",forFocus:true});
  });
  const btn="h-7 px-2 justify-center rounded hover:bg-accent disabled:opacity-40";
  return <View class="flex-1">
    <View class="px-2 py-1 flex-row items-center gap-1">
      <Button testID="files-parent" class={btn} accessibilityLabel="Parent folder" disabled={!parent() || busy()}
        onPress={()=>void list(parent())}><Text class="text-sm text-foreground">↑</Text></Button>
      {!atRoot()?<Button class={btn} testID="files-root" accessibilityLabel="Working directory" onPress={()=>void list(root)}>
        <Icon name="folder" size={14}/></Button>:null}
      <View selectable class="flex-1"><Text class="truncate text-xs font-mono text-foreground">{path()}</Text></View>
      <Button testID="files-refresh" accessibilityLabel="Refresh" class={btn} disabled={busy()}
        onPress={()=>void list(path(),true)}><Icon name="refresh" size={14}/></Button>
    </View>
    <View class="p-2 flex-row flex-wrap gap-1 border-b border-divider items-center">
      <Input testID="files-search" accessibilityLabel="Search files" placeholder="Search this folder"
        class="flex-1 min-w-[110px] h-7 text-xs text-foreground rounded border border-input px-2"
        value={query()} onChange={e=>query.set(e.value)}/>
      {["Name","Modified","Size"].map(field=><Button class={btn+(sort()===field?" bg-accent":"")} onPress={()=>sort.set(field)}>
        <Text class="text-xs text-foreground">{field}</Text></Button>)}
      <Button class={btn} onPress={()=>grid.set(!grid())}>
        <Text class="text-xs text-foreground">{grid()?"List":"Grid"}</Text></Button>
    </View>
    {openFailed()?<Text class="p-2 text-xs text-destructive">{t.filesOpenFailed}</Text>:null}
    {error()?<View class="p-3 gap-2">
      <Text class="text-xs text-destructive">{error()}</Text>
      <Button class={btn+" self-start"} onPress={()=>void list(path(),true)}><Text class="text-sm text-foreground">{t.filesRetry}</Text></Button>
    </View>:busy() || !visible().length?<Text class="text-sm text-muted-foreground p-4">
      {busy()?"Loading files…":query()?"No matching files":"This folder is empty"}
    </Text>:<Scroll class="flex-1" contentClass={grid()?"p-2 flex-row flex-wrap gap-2":"p-2"}>
      {visible().map(entry=><View role="button" focusable testID={"entry-"+entry.name} accessibilityLabel={entry.name}
        ref={node=>{if (node) refs.set(entry.path,node);else refs.delete(entry.path);}}
        onFocus={()=>focused.set(entry)} onBlur={()=>{if (focused()===entry) focused.set(null);}}
        onPress={e=>{
          selected.set(entry.path);
          refs.get(entry.path)?.focus();
          if (e.clickCount===2 || e.clickCount===0) activate(entry);
        }}
        class={"rounded px-2 gap-2 items-center hover:bg-accent focus-visible:bg-accent "+
          (grid()?"w-[108px] h-20 justify-center":"h-8 flex-row")+(selected()===entry.path?" bg-row-selected":"")}>
        <Icon name={entry.isDir?"folder":"fileCode"} size={grid()?22:14}/>
        <Text class={"text-xs text-foreground truncate "+(grid()?"max-w-full":"flex-1")}>{entry.name}</Text>
        {!grid() && !entry.isDir?<Text class="text-xs text-muted-foreground">{size(entry.size)}</Text>:null}
        {!grid() && entry.mtime!==undefined?<Text class="text-xs text-muted-foreground">{new Date(entry.mtime).toLocaleDateString()}</Text>:null}
      </View>)}
    </Scroll>}
    {truncated()?<Text class="text-xs text-muted-foreground p-2">Some files were omitted.</Text>:null}
  </View>;
}
