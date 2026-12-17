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
import { session as sessionEn } from "../../../packages/client/src/i18n/catalogs/en/session";
import { session as sessionJa } from "../../../packages/client/src/i18n/catalogs/ja/session";
import { session as sessionZh } from "../../../packages/client/src/i18n/catalogs/zh-CN/session";
import type { KaxStore } from "../store";
import type { FsEntry } from "../types";
import type { ReferenceTab } from "../workspace";
import { Icon } from "../ui/icons";

type Props={store:KaxStore;tab:Extract<ReferenceTab,{kind:"files"}>};
export function filesLabels(store:KaxStore) {
  return {en:sessionEn,ja:sessionJa,"zh-CN":sessionZh}[resolveLocale(store.settings().locale,localeSettings().languages)].sessionHeader;
}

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
        onPress={()=>{if (showStore()) store.openPluginStore(host());}}>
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

type Selection={
  root:string;origin:"local"|"relay";machineId:string;windows:boolean;
  places:{name:string;path:string}[];file:boolean;
  active:()=>boolean;select:(path:string)=>void;cancel:()=>void;
  labels:()=>{cancel:string;select:string};
};

export function Browser(props:Props|{store:KaxStore;picker:Selection}) {
  const store=props.store;
  const tab="tab" in props?props.tab:undefined;
  const picker="picker" in props?props.picker:undefined;
  const {root,origin,machineId,windows}=tab ?? picker!;
  const path=signal(root);
  let requested=root;
  const address=signal<string|undefined>(undefined);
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
  // Session tabs stay rooted at their checkout. An explicit picker can
  // navigate between places, with every listing authorized by the daemon.
  const key=(p:string)=>normalizePath(windows?p.toLowerCase():p);
  const inside=(p:string)=>!!p && (!!picker || isUnderRoot(key(root),key(p)));
  const atRoot=()=>key(path())===key(root);
  let version=0;
  let disposed=false;
  cleanup(()=>{disposed=true;version++;});
  const active=()=>!disposed && (tab?store.filesAvailable(tab) && store.activeReferenceTab()?.id===tab.id:picker!.active());
  const selectedEntry=computed(()=>visible().find(e=>e.path===selected()));
  const tabStop=computed(()=>(selectedEntry()??visible()[0])?.path);
  const chosen=computed(()=>{
    if(!picker || busy() || error() || address()!==undefined)return "";
    if(!selected())return !picker.file && !query()?path():"";
    const item=selectedEntry();
    return item && item.isDir===!picker.file?item.path:"";
  });
  async function list(next:string,refresh=false) {
    if (!active() || !inside(next)) return;
    const ticket=++version;
    const previous=path();
    const fallback=refresh?parent():key(previous)!==key(next) && isUnderRoot(key(previous),key(next))?previous:"";
    busy.set(true);
    address.set(undefined);
    requested=next;
    // Retry targets the failed request. Refresh and Up belong to the
    // last successful listing; session tabs also offer Up on denied children.
    if (!picker) {
      path.set(next);
      parent.set(fallback);
    }
    if (!refresh) query.set("");
    error.set("");
    openFailed.set(false);
    selected.set("");
    entries.set([]);
    truncated.set(false);
    try {
      const answer=await store.browseRemote(machineId,next,origin);
      if (ticket!==version || !active()) return;
      const current=answer.path??next;
      if (!inside(current)) throw Error(filesLabels(store).filesUnavailable);
      path.set(current);
      const up=answer.parent;
      const boundary=picker?picker.places.some(p=>key(p.path)===key(current)):atRoot();
      parent.set(!boundary && up && inside(up) && key(up)!==key(current) &&
        (picker || isUnderRoot(key(up),key(current)))?up:"");
      entries.set((answer.entries??[]).filter(e=>inside(e.path)));
      truncated.set(!!answer.truncated);
    } catch (cause) {
      if (ticket===version && active()) error.set(cause instanceof Error?cause.message:String(cause));
    } finally {if (ticket===version) busy.set(false);}
  }
  untracked(()=>void list(root));
  function highlight(entry:FsEntry) {
    address.set(undefined);
    selected.set(entry.path);
  }
  function activate(entry:FsEntry) {
    if (!active() || busy() || !visible().includes(entry)) return;
    if (entry.isDir) void list(entry.path);
    else if (picker) {
      highlight(entry);
      if(chosen())picker.select(entry.path);
    } else {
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
      highlight(next);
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
      {!picker && !atRoot()?<Button class={btn} testID="files-root" accessibilityLabel="Working directory" onPress={()=>void list(root)}>
        <Icon name="folder" size={14}/></Button>:null}
      {picker?<Input testID="picker-path" accessibilityLabel="Folder path" placeholder="Folder path"
        class="flex-1 h-7 text-xs font-mono text-foreground rounded border border-input px-2"
        disabled={busy()} value={address()??path()} onChange={e=>address.set(e.value===path()?undefined:e.value)}
        onSubmit={()=>{
          const next=address()?.trim();
          if (!next) address.set(undefined);
          else if (!busy()) void list(next);
        }}/>:
        <View selectable class="flex-1"><Text class="truncate text-xs font-mono text-foreground">{path()}</Text></View>}
      <Button testID="files-refresh" accessibilityLabel="Refresh" class={btn} disabled={busy()}
        onPress={()=>void list(path(),true)}><Icon name="refresh" size={14}/></Button>
    </View>
    <View class="p-2 flex-row flex-wrap gap-1 border-b border-divider items-center">
      <Input testID="files-search" accessibilityLabel="Search files" placeholder="Search this folder"
        class="flex-1 min-w-[110px] h-7 text-xs text-foreground rounded border border-input px-2"
        value={query()} onChange={e=>query.set(e.value)}/>
      {["Name","Modified","Size"].map(field=><Button class={btn+(sort()===field?" bg-accent":"")} onPress={()=>sort.set(field)}>
        <Text class="text-xs text-foreground">{field}</Text></Button>)}
      {["List","Grid"].map(mode=><Button testID={"files-"+mode.toLowerCase()} accessibilityLabel={mode+" view"}
        selected={grid()===(mode==="Grid")} class={btn+(grid()===(mode==="Grid")?" bg-accent":"")} onPress={()=>grid.set(mode==="Grid")}>
        <Text class="text-xs text-foreground">{mode}</Text></Button>)}
    </View>
    {picker?<View class="flex-row flex-wrap items-center gap-1 px-2 py-1">
      <Text class="text-muted-foreground text-xs">{visible().length+(truncated()?"+":"")+" items"}</Text>
      {picker.places.map(place=><Button class={btn+" flex-row items-center gap-1"} selected={key(place.path)===key(path())}
        onPress={()=>void list(place.path)}><Icon name="folder" size={13}/><Text class="text-xs text-foreground">{place.name}</Text></Button>)}
    </View>:null}
    {openFailed()?<Text class="p-2 text-xs text-destructive">{filesLabels(store).filesOpenFailed}</Text>:null}
    {error()?<View class="p-3 gap-2">
      <Text class="text-xs text-destructive">{error()}</Text>
      <Button class={btn+" self-start"} onPress={()=>void list(requested,true)}><Text class="text-sm text-foreground">{filesLabels(store).filesRetry}</Text></Button>
    </View>:busy() || !visible().length?<Text class="text-sm text-muted-foreground p-4">
      {busy()?"Loading files…":query()?"No matching files":"This folder is empty"}
    </Text>:<Scroll role="listbox" accessibilityLabel="Remote files" class="flex-1" contentClass={grid()?"p-2 flex-row flex-wrap gap-2":"p-2"}>
      {visible().map(entry=><View role="option" focusable={entry.path===tabStop()}
        accessibilityState={{selected:selected()===entry.path}} testID={"entry-"+entry.name} accessibilityLabel={entry.name}
        ref={node=>{if (node) refs.set(entry.path,node);else refs.delete(entry.path);}}
        onFocus={()=>focused.set(entry)} onBlur={()=>{if (focused()===entry) focused.set(null);}}
        onPress={e=>{
          highlight(entry);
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
    {picker?<View class="mt-auto p-3 border-t border-divider flex-row items-center gap-2">
      <Text class="flex-1 truncate text-xs text-muted-foreground">{chosen() || "Nothing selected"}</Text>
      <Button class={btn} onPress={picker.cancel}><Text class="text-sm text-foreground">{picker.labels().cancel}</Text></Button>
      <Button class={btn+" bg-primary"} testID={picker.file?"select-file":"select-folder"} disabled={!chosen()}
        onPress={()=>{const value=chosen();if(value && active()) picker.select(value);}}>
        <Text class="text-sm text-primary-foreground">{picker.labels().select}</Text>
      </Button>
    </View>:null}
  </View>;
}
