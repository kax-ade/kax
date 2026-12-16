import { cleanup, computed, effect, keymap, localeSettings, Scroll, Text, View, signal, untracked, type ViewRef } from "nsh";
import { Button, Dialog } from "nsh/base";
import { Input } from "../../ui/Input";
import { resolveLocale } from "../../../../packages/client/src/i18n/locale";
import { project as en } from "../../../../packages/client/src/i18n/catalogs/en/project";
import { project as ja } from "../../../../packages/client/src/i18n/catalogs/ja/project";
import { project as zh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/project";
import type { KaxStore } from "../../store";
import type { FsEntry, RemoteMachineInfo } from "../../types";
import { Icon } from "../../ui/icons";
import { Browser, filesLabels } from "../SessionFiles";

export type RemoteTarget = {store:KaxStore; machine:RemoteMachineInfo;origin?:"local"|"relay"};

export function fileTarget(path:string,style?:string) {
  const windows=style==="windows" || (!style && /^(?:[a-z]:[\\/]|[\\]{2})/i.test(path));
  const normalized=windows?path.replaceAll("/","\\"):path;
  const slash=normalized.lastIndexOf(windows?"\\":"/");
  if (slash<0 || slash===path.length-1) return;
  const parent=normalized.slice(0,slash);
  if (windows && normalized.startsWith("\\\\")) {
    // A share is a root, never a filename on a bare server.
    const unc=normalized.replace(/^\\\\\?\\UNC\\/i,"\\\\");
    if (unc.split("\\").length<5) return;
  }
  const drive=windows && /^(?:\\\\\?\\)?[a-z]:$/i.test(parent);
  return {parent:path.slice(0,!slash || drive?slash+1:slash),name:path.slice(slash+1),windows};
}

export function RemoteFolderPicker(props: {target: RemoteTarget; initial:string; select:(path:string)=>void; cancel:()=>void; file?:boolean}) {
  const {store,machine,origin="relay"} = props.target;
  const labels={en,ja,"zh-CN":zh};
  const t=()=>labels[resolveLocale(store.settings().locale,localeSettings().languages)].pathPicker;
  const title=()=>t().title.replace("{{machine}}",()=>machine.name);
  const scope=()=>JSON.stringify([store.daemonUrl(),store.relayAccountId(),store.relayUrl(),store.shared.selected(),!!props.file,
    origin==="local"?[store.daemonInfo()?.machineId,store.daemonInfo()?.pid]:null]);
  const opened=untracked(scope);
  const managed=untracked(()=>!!store.filesEditor(machine.machineId));
  type Listing = Awaited<ReturnType<KaxStore["browseRemote"]>>;
  const roots = signal<Listing["roots"]>(undefined);
  const listing = signal<Listing | null>(null);
  const path = signal(props.initial);
  const revealed=signal("");
  const branches=signal(new Map<string,Listing|string|null>());
  const refs=new Map<string,ViewRef>();
  const focused=signal("");
  const anchor=signal("");
  const selected=signal("");
  const loading = signal(false);
  const failure = signal("");
  const active = () => opened===scope() && (!managed || !!store.filesEditor(machine.machineId)) &&
    (props.target.origin ?? "relay") === origin && props.target.machine.machineId === machine.machineId &&
    (origin==="local" ? store.connectionState()==="connected" :
      store.relayState()==="connected" && store.remoteMachines().some(m => m.machineId === machine.machineId && m.online));
  const button = "px-3 h-8 rounded-md hover:bg-accent justify-center disabled:opacity-40";
  let version = 0;
  let edits=0;
  let closed=false;
  cleanup(()=>{closed=true;version++;});
  function cancel() {
    if (closed) return;
    closed=true;
    version++;
    props.cancel();
  }
  effect(()=>{if (!active()) untracked(cancel);});
  if (managed) {
    const start=signal("");
    async function places() {
      if (closed || !active() || loading()) return;
      failure.set("");
      loading.set(true);
      try {
        const answer=await store.browseRemote(machine.machineId,undefined,origin);
        if (closed || !active())return;
        roots.set(answer.roots ?? []);
        const home=props.initial.trim() || answer.home || answer.roots?.[0]?.path;
        if (!home) throw Error(filesLabels(store).filesUnavailable);
        start.set(home);
      } catch {
        if (!closed && active())failure.set(filesLabels(store).filesUnavailable);
      } finally {if(!closed)loading.set(false);}
    }
    untracked(()=>void places());
    return <Dialog open accessibilityLabel={title()} backdropClass="bg-black/50" onOpenChange={e=>{if(!e.open)cancel();}}
      class="m-auto w-[896px] max-w-[90%] h-[680px] max-h-[85%] rounded-xl bg-background shadow-lg overflow-hidden">
      <Text class="text-sm font-semibold text-foreground px-4 py-3 border-b border-divider">{title()}</Text>
      {start()?<Browser store={store} picker={{
        root:start(),places:roots()??[],file:!!props.file,origin,machineId:machine.machineId,labels:t,
        windows:machine.pathStyle==="windows",active:()=>!closed && active(),cancel,
        select:value=>{
          if(closed || !active())return;
          closed=true;
          props.select(value);
        },
      }}/>:<View class="flex-1 justify-center items-center gap-3">
        <Text class="text-sm text-muted-foreground">{failure() || t().listing}</Text>
        {failure()?<Button class={button} onPress={()=>void places()}><Text class="text-sm text-foreground">{filesLabels(store).filesRetry}</Text></Button>:null}
        <Button class={button} onPress={cancel}><Text class="text-sm text-foreground">{t().cancel}</Text></Button>
      </View>}
    </Dialog>;
  }
  // The path field can hold focus inside another dialog. Escape belongs to this picker.
  cleanup(keymap.bind("escape",cancel,{when:"always",forFocus:true}));
  async function load(value?:string) {
    if (closed || !active()) return;
    const ticket = ++version;
    const revision=edits;
    loading.set(true);
    failure.set("");
    listing.set(null);
    branches.set(new Map());
    focused.set("");
    anchor.set("");
    selected.set("");
    revealed.set("");
    requests.clear();
    let attempted="";
    try {
      if (!roots()?.length) {
        const answer = await store.browseRemote(machine.machineId,undefined,origin);
        if (ticket !== version || !active()) return;
        roots.set(answer.roots ?? []);
        value ||= answer.home || answer.roots?.[0]?.path;
      }
      if (!value) throw new Error("No folders available.");
      attempted=value;
      if (revision===edits) path.set(value);
      let result:Listing;
      let picked="";
      try {
        result=await store.browseRemote(machine.machineId,value,origin);
      } catch (error) {
        // A typed file isn't listable. Confirm it against its parent's
        // entries; never accept arbitrary text as a file on another machine.
        const target=fileTarget(value,machine.pathStyle);
        if (!props.file || !target || ticket!==version || !active()) throw error;
        try {result=await store.browseRemote(machine.machineId,target.parent,origin);}
        catch {throw error;}
        const files=result.entries?.filter(e=>!e.isDir)??[];
        const candidates=target.windows?files.filter(e=>e.name.toLowerCase()===target.name.toLowerCase()):[];
        const found=files.find(e=>e.name===target.name) ?? (candidates.length===1?candidates[0]:undefined);
        if (!found) {
          if (result.truncated) throw new Error(t().truncated.replace("{{path}}",()=>target.parent),{cause:error});
          throw error;
        }
        picked=found.path;
      }
      if (ticket !== version || !active()) return;
      if (revision===edits) {
        revealed.set(picked);
        selected.set(picked);
        path.set(picked || result.path || value);
      }
      listing.set(result);
    } catch (err) {
      const message=err instanceof Error?err.message:String(err);
      if (ticket === version) failure.set((attempted?t().errorPath:t().errorMachine)
        .replace("{{path}}",()=>attempted).replace("{{message}}",()=>message));
    } finally { if (ticket === version) loading.set(false); }
  }
  const canGo=()=>active() && !loading() && !!path().trim();
  const go=()=>{if (canGo()) void load(path().trim());};
  const chosen=()=>{
    const current=selected() || (!props.file?listing()?.path:"");
    return active() && current && current===path()?current:"";
  };
  const select = () => {
    const current=chosen();
    if (closed || !current) return;
    closed=true;
    version++;
    props.select(current);
  };
  const parent = () => roots()?.some(r => r.path === listing()?.path) ? undefined : listing()?.parent;
  type Row={entry:FsEntry;depth:number;parent:string};
  const rows=computed(()=>{
    const all:Row[]=[];
    const seen=new Set<string>();
    const walk=(dir:Listing,depth:number,parent:string)=>{
      const entries=(dir.entries??[]).filter(e=>(props.file || e.isDir) && (!e.name.startsWith(".") || e.path===revealed()))
        .sort((a,b)=>Number(b.isDir)-Number(a.isDir)||a.name.localeCompare(b.name));
      for(const entry of entries) {
        if(!entry.path || seen.has(entry.path)) continue;
        seen.add(entry.path);
        all.push({entry,depth,parent});
        const branch=branches().get(entry.path);
        if(branch && typeof branch!=="string") walk(branch,depth+1,entry.path);
      }
    };
    const top=listing();
    if(top) walk(top,0,"");
    return all;
  });
  function pick(e:FsEntry){
    if(closed || !active()) return;
    selected.set(props.file && e.isDir?"":e.path);
    path.set(e.path);
  }
  let sequence=0;
  const requests=new Map<string,number>();
  untracked(()=>void load(props.initial));
  async function toggle(e:FsEntry,retry=false){
    if(closed || !active() || !e.isDir) return;
    const key=e.path;
    const ticket=++sequence;
    const root=version;
    if(branches().has(key) && !retry){
      const removed=new Set([key]);
      for(const row of rows()) if(removed.has(row.parent)) removed.add(row.entry.path);
      const next=new Map(branches());
      for(const path of removed) {requests.delete(path);next.delete(path);}
      if(removed.has(selected()) || removed.has(path())) pick(e);
      if(removed.has(anchor())) anchor.set(key);
      branches.set(next);
      return;
    }
    requests.set(key,ticket);
    branches.update(old=>new Map(old).set(key,null));
    let result:Listing|string;
    try {result=await store.browseRemote(machine.machineId,key,origin);}
    catch(error){result=t().errorPath.replace("{{path}}",()=>key).replace("{{message}}",()=>error instanceof Error?error.message:String(error));}
    if(root!==version || !active() || requests.get(key)!==ticket) return;
    requests.delete(key);
    branches.update(old=>new Map(old).set(key,result));
  }
  function activate(e:FsEntry){
    pick(e);
    if(e.isDir && props.file) void toggle(e);
    else select();
  }
  effect(()=>{
    const items=rows();
    const index=items.findIndex(r=>r.entry.path===focused());
    const row=items[index];
    if(!row) return;
    const move=(i:number)=>{
      const target=items[i];
      if(!target) return;
      anchor.set(target.entry.path);
      refs.get(target.entry.path)?.focus();
    };
    const expanded=branches().has(row.entry.path);
    return keymap.bind({up:()=>move(index-1),down:()=>move(index+1),home:()=>move(0),end:()=>move(items.length-1),
      right:()=>{if(!expanded || typeof branches().get(row.entry.path)==="string") void toggle(row.entry,true);
        else if(items[index+1]?.parent===row.entry.path) move(index+1);},
      left:()=>{if(expanded) void toggle(row.entry);else move(items.findIndex(item=>item.entry.path===row.parent));},
      enter:()=>activate(row.entry)},{when:"notEditing",forFocus:true});
  });
  return <Dialog open accessibilityLabel={title()} backdropClass="bg-black/50" onOpenChange={e => { if (!e.open) cancel(); }}
    class="m-auto w-[896px] max-w-[90%] h-[680px] max-h-[85%] rounded-xl bg-background shadow-lg overflow-hidden">
    <Text class="text-sm font-semibold text-foreground px-4 py-3 border-b border-divider">{title()}</Text>
    <View class="flex-row items-center gap-2 p-3">
      <Button class={button} disabled={!parent()} onPress={() => void load(parent()!)} accessibilityLabel="Parent folder">
        <Text class="text-foreground text-sm">↑</Text>
      </Button>
      <Input testID="picker-path" accessibilityLabel={t().pathAria} class="flex-1 h-8 border border-input rounded-sm px-2 text-xs font-mono text-foreground"
        placeholder={t().pathPlaceholder} value={path()} onChange={e => {edits++;selected.set("");path.set(e.value);}} onSubmit={go}/>
      <Button testID="picker-go" class={button} disabled={!canGo()} onPress={go}><Text class="text-sm text-foreground">{t().go}</Text></Button>
    </View>
    <View class="flex-row flex-1 border-t border-divider">
      <Scroll class="w-44 bg-accent" contentClass="p-2 gap-1">
        {(roots() ?? []).map(r => <Button class="h-8 px-2 justify-center hover:bg-row-selected rounded-md" onPress={() => void load(r.path)}>
          <Text class="text-sm text-foreground truncate">{r.name}</Text>
        </Button>)}
      </Scroll>
      <Scroll class="flex-1" contentClass="p-2 gap-1">
        {loading() ? <Text class="text-xs text-muted-foreground">{t().listing}</Text> : null}
        {failure() ? <View class="gap-2">
          <Text class="text-xs text-destructive">{failure()}</Text>
          <Button class={button + " self-start"} onPress={() => void load(path().trim())}><Text class="text-sm text-foreground">Retry</Text></Button>
        </View> : null}
        <View role="tree" accessibilityLabel={t().entriesAria}>
          {rows().map(({entry:e,depth},index)=>{
            const expanded=()=>branches().has(e.path);
            const branch=()=>branches().get(e.path);
            const notice=()=>{
              const child=branch();
              return child===null?t().listing:typeof child==="string"?child:child?.truncated?
                t().truncated.replace("{{path}}",()=>e.path):"";
            };
            return <View style={{paddingLeft:Math.min(depth,12)*16}}>
              <View class="flex-row items-center">
                {e.isDir?<Button focusable={false} testID={"toggle-dir-"+e.name} class="w-6 h-8 items-center justify-center"
                  accessibilityLabel={(expanded()?"Collapse ":"Expand ")+e.name} onPress={()=>void toggle(e)}>
                  <Icon name={expanded()?"chevronDown":"chevronRight"} size={12}/>
                </Button>:<View class="w-6"/>}
                <View testID={(e.isDir?"open-dir-":"select-file-")+e.name}
                  role="treeitem" focusable={anchor()?anchor()===e.path:index===0} accessibilityLabel={e.name} accessibilityDescription={e.path}
                  accessibilityState={{selected:chosen()===e.path,expanded:e.isDir?expanded():undefined}}
                  ref={node=>{if(node) refs.set(e.path,node); else refs.delete(e.path);}}
                  onFocus={()=>{anchor.set(e.path);focused.set(e.path);pick(e);}} onBlur={()=>{if(focused()===e.path) focused.set("");}}
                  onPress={event=>{
                    anchor.set(e.path);
                    refs.get(e.path)?.focus();
                    if(event.clickCount===2) activate(e);else pick(e);
                  }}
                  class={"flex-row flex-1 h-8 rounded-md items-center gap-2 px-2 hover:bg-accent focus-visible:bg-accent"+
                    (chosen()===e.path?" bg-row-selected":"")}>
                  <Icon name={e.isDir?expanded()?"folderOpen":"folder":"fileCode"} size={14}/>
                  <Text class="text-sm text-foreground truncate flex-1">{e.name}</Text>
                </View>
              </View>
              {notice()?<Text class={typeof branch()==="string"?"text-xs text-destructive":"text-xs text-muted-foreground"}>{notice()}</Text>:null}
              {typeof branch()==="string"?<Button class={button+" self-start"} onPress={()=>void toggle(e,true)}>
                <Text class="text-sm text-foreground">Retry</Text>
              </Button>:null}
            </View>;
          })}
        </View>
        {listing()?.truncated ? <Text class="text-xs text-muted-foreground">{t().truncated.replace("{{path}}",()=>listing()?.path??"")}</Text> : null}
      </Scroll>
    </View>
    <View class="p-3 border-t border-divider flex-row items-center gap-2">
      <Text class="flex-1 truncate text-xs text-muted-foreground">{chosen()?t().selecting.replace("{{path}}",chosen):props.file?t().selectNoFile:t().selectNothing}</Text>
      <Button class={button} onPress={cancel}><Text class="text-sm text-foreground">{t().cancel}</Text></Button>
      <Button testID={props.file?"select-file":"select-folder"} class={button + " bg-primary"} disabled={!chosen()} onPress={select}>
        <Text class="text-sm text-primary-foreground">{t().select}</Text>
      </Button>
    </View>
  </Dialog>;
}
