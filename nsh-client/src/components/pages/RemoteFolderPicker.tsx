import { cleanup, effect, localeSettings, Scroll, Text, View, signal, untracked } from "nsh";
import { Button, Dialog } from "nsh/base";
import { Input } from "../../ui/Input";
import { resolveLocale } from "../../../../packages/client/src/i18n/locale";
import { project as en } from "../../../../packages/client/src/i18n/catalogs/en/project";
import { project as ja } from "../../../../packages/client/src/i18n/catalogs/ja/project";
import { project as zh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/project";
import type { KaxStore } from "../../store";
import type { RemoteMachineInfo } from "../../types";
import { Icon } from "../../ui/icons";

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
  const scope=()=>JSON.stringify([store.daemonUrl(),store.relayAccountId(),store.relayUrl(),store.shared.selected(),!!props.file]);
  const opened=untracked(scope);
  type Listing = Awaited<ReturnType<KaxStore["browseRemote"]>>;
  const roots = signal<Listing["roots"]>(undefined);
  const listing = signal<Listing | null>(null);
  const path = signal(props.initial);
  const file=signal("");
  const loading = signal(false);
  const failure = signal("");
  const active = () => opened===scope() && (props.target.origin ?? "relay") === origin && props.target.machine.machineId === machine.machineId &&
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
  async function load(value?:string) {
    if (closed || !active()) return;
    const ticket = ++version;
    const revision=edits;
    loading.set(true);
    failure.set("");
    listing.set(null);
    file.set("");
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
        file.set(picked);
        path.set(picked || result.path || value);
      }
      listing.set(result);
    } catch (err) {
      const message=err instanceof Error?err.message:String(err);
      if (ticket === version) failure.set((attempted?t().errorPath:t().errorMachine)
        .replace("{{path}}",()=>attempted).replace("{{message}}",()=>message));
    } finally { if (ticket === version) loading.set(false); }
  }
  untracked(()=>void load(props.initial));
  const canGo=()=>active() && !loading() && !!path().trim();
  const go=()=>{if (canGo()) void load(path().trim());};
  const chosen=()=>{
    const current=props.file?file():listing()?.path;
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
  return <Dialog open accessibilityLabel={title()} backdropClass="bg-black/50" onOpenChange={e => { if (!e.open) cancel(); }}
    class="m-auto w-[896px] max-w-[90%] h-[680px] max-h-[85%] rounded-xl bg-background shadow-lg overflow-hidden">
    <Text class="text-sm font-semibold text-foreground px-4 py-3 border-b border-divider">{title()}</Text>
    <View class="flex-row items-center gap-2 p-3">
      <Button class={button} disabled={!parent()} onPress={() => void load(parent()!)} accessibilityLabel="Parent folder">
        <Text class="text-foreground text-sm">↑</Text>
      </Button>
      <Input testID="picker-path" accessibilityLabel={t().pathAria} class="flex-1 h-8 border border-input rounded-sm px-2 text-xs font-mono text-foreground"
        placeholder={t().pathPlaceholder} value={path()} onChange={e => {edits++;file.set("");path.set(e.value);}} onSubmit={go}/>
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
        {(listing()?.entries ?? []).filter(e => e.isDir).sort((a,b) => a.name.localeCompare(b.name)).map(e =>
          <Button testID={"open-dir-" + e.name} class="flex-row h-8 rounded-md items-center gap-2 px-2 hover:bg-accent" onPress={() => void load(e.path)}>
            <Icon name="folder" size={14}/><Text class="text-sm text-foreground truncate">{e.name}</Text>
          </Button>
        )}
        {props.file ? (listing()?.entries ?? []).filter(e => !e.isDir).sort((a,b) => a.name.localeCompare(b.name)).map(e =>
          <Button testID={"select-file-" + e.name} class={button+(chosen()===e.path?" bg-accent":"")} disabled={!active()}
            onPress={() => { if (active()) {file.set(e.path);path.set(e.path);} }}>
            <Text class="text-xs font-mono text-foreground truncate">{e.name}</Text>
          </Button>
        ) : null}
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
