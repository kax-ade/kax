import { cleanup, computed, effect, keymap, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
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
    {props.store.workspaceFiles()?.id===props.tab.id?<Browser store={props.store} tab={props.tab}/>:
      <Text class="text-sm text-muted-foreground p-4">{t.filesUnavailable}</Text>}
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
  const active=()=>!disposed && store.workspaceFiles()?.id===tab.id && store.activeReferenceTab()?.id===tab.id;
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
