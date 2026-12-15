import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { Input } from "../ui/Input";
import { ProviderExecutable, PROVIDER_EXECUTABLE_METHODS } from "../../../packages/protocol/src/binding";
import { PROVIDERS } from "../../../packages/protocol/src/providers";
import { RECOMMENDED_CLI_VERSIONS, recommendsCliUpdate } from "../../../packages/client/src/components/machine/providerRecommendations";
import { samePath } from "../../../packages/client/src/components/settings/nodeSource";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import type { KaxStore } from "../store";
import type { VendorName } from "../types";
import { providerLabel } from "../ui/ProviderIcon";
import { Icon } from "../ui/icons";
import { TOOLTIP_CLASS } from "../ui/tokens";
import { RemoteFolderPicker } from "./pages/RemoteFolderPicker";
import { ProviderCliUpdate } from "./ProviderCliUpdate";

const t=machine.providers.executable;
const labels={auto:t.methodAuto,path:t.methodPath,env:t.methodEnv};
const hint=(label:string)=><Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label}</Text></Tooltip>;
type Host={origin:"local"|"relay";id:string};
type Method="auto"|"path"|"env";

export function providerPrograms(store:KaxStore,host:()=>Host|undefined,vendor:()=>VendorName) {
  const rows=signal<Partial<Record<VendorName,ProviderExecutable>>>({});
  const program=computed(()=>rows()[vendor()]);
  const blocked=computed(()=>{
    const p=program();
    return !!p && (p.state===undefined?!p.path:p.state==="missing" || p.state==="rejected");
  });
  const writing=signal(false);
  const reading=signal(false);
  const loaded=signal(false);
  const providerReply=signal<Record<string,unknown>|null>(null);
  const error=signal("");
  const draft=signal<string|null>(null);
  const browsing=signal(false);
  const identity=computed(()=>{
    const h=host();
    if (!h || store.searchOffline(h.origin,h.id)) return "";
    return JSON.stringify([h.origin,h.id,store.pluginContext(h.origin)]);
  });
  const locked=()=>!host() || writing() || !!store.machineWriteBlock(host()!.origin,host()!.id);
  const path=()=>draft()??program()?.configuredPath??program()?.path??"";
  const method=computed(()=>draft()===null?program()?.method:"path");
  const remote=()=>host()?.origin==="relay"?store.remoteMachines().find(m=>m.machineId===host()?.id):undefined;
  let key="",request="",generation=0,checks=0;
  let timer:ReturnType<typeof setTimeout>|undefined;
  function finish(message="") {
    clearTimeout(timer);
    request="";
    reading.set(false);
    writing.set(false);
    error.set(message);
  }
  function read() {
    const h=host();
    if (!h || !key || key!==identity() || writing()) return;
    reading.set(true);
    clearTimeout(timer);
    error.set("");
    try {
      request=store.readModelProfiles(h.origin,h.id);
      timer=setTimeout(()=>finish("Provider request timed out."),15000);
    } catch(e) {finish(e instanceof Error?e.message:String(e));}
  }
  function write(choice:Method,value=path().trim()) {
    const h=host(),p=program();
    if (!h || !p || !key || identity()!==key || locked()) return;
    if (choice==="path" && !value) return;
    if (choice===p.method && (choice!=="path" || p.configuredPath===value)) {draft.set(null);return;}
    if (choice==="env" && p.envValue===undefined) return;
    clearTimeout(timer);
    checks=0;
    writing.set(true);
    error.set("");
    try {
      request=store.providerExecutable(h.origin,h.id,vendor(),choice,choice==="path"?value:null,p.configVersion||null);
      timer=setTimeout(()=>finish("Executable change timed out. Reopen Providers to check this machine."),15000);
    } catch(e) {finish(String(e));}
  }
  cleanup(store.onProviderControl((origin,msg)=>{
    const h=host();
    if (!h || h.origin!==origin || !request || request!==msg.requestId || key!==identity() ||
        (origin==="relay" && msg.sourceMachineId!==h.id)) return;
    if (msg.type==="session.event") {
      const event=msg.event as {kind?:string;data?:{message?:string}};
      if (event?.kind==="error") finish(event.data?.message||"Failed to read provider settings.");
      return;
    }
    if (msg.type!=="machine.providers.result" || !Array.isArray(msg.providers)) return;
    const next:Partial<Record<VendorName,ProviderExecutable>>={};
    for (const row of msg.providers) {
      if (!row || !Object.hasOwn(PROVIDERS,row.vendor)) continue;
      const parsed=ProviderExecutable.safeParse(row.executable);
      if (parsed.success) next[row.vendor as VendorName]=parsed.data;
    }
    if (writing()) draft.set(null);
    rows.set(next);
    providerReply.set(msg);
    loaded.set(true);
    finish();
    if (next[vendor()]?.state==="checking" && checks++<8) timer=setTimeout(read,750);
  }));
  effect(()=>{
    const next=identity();
    if (key===next) return;
    key=next;
    untracked(()=>{
      generation++;
      finish();
      rows.set({});
      loaded.set(false);
      providerReply.set(null);
      draft.set(null);
      checks=0;
      browsing.set(false);
      read();
    });
  });
  effect(()=>{
    if (locked() && browsing()) {
      generation++;
      browsing.set(false);
    }
  });
  let last=untracked(vendor);
  effect(()=>{
    const v=vendor();
    if (v===last) return;
    last=v;
    untracked(()=>{
      generation++;
      browsing.set(false);
      draft.set(null);
      checks=0;
      if (writing() || program()?.state==="checking") {finish();read();}
      else error.set("");
    });
  });
  cleanup(()=>{generation++;clearTimeout(timer);});
  function picked(file:string) {
    browsing.set(false);
    if (locked() || !file.trim()) return;
    draft.set(file);
    write("path",file.trim());
  }
  async function browse() {
    if (locked() || browsing()) return;
    browsing.set(true);
    if (host()?.origin==="relay") return;
    const ticket=generation;
    try {
      const file=await store.browseExecutable();
      if (ticket===generation && file) picked(file);
    } catch(e) {if (ticket===generation) error.set(String(e));}
    finally {if (ticket===generation) browsing.set(false);}
  }
  return {store,host,vendor,program,blocked,writing,reading,locked,remote,method,path,draft,write,browse,browsing,picked,error,loaded,read,providerReply};
}

export function ProviderExecutableSection(props:{state:ReturnType<typeof providerPrograms>}) {
  const s=props.state;
  const p=s.program;
  const label=(value:string)=>value.replaceAll("{{vendor}}",providerLabel(s.vendor()))
    .replaceAll("{{command}}",PROVIDERS[s.vendor()].executable.command)
    .replaceAll("{{version}}",RECOMMENDED_CLI_VERSIONS[s.vendor()])
    .replaceAll("{{current}}",p()?.version??"")
    .replaceAll("{{name}}",p()?.envVar??"KAX_"+s.vendor().toUpperCase()+"_PATH");
  const detail=(m:Method)=>p()?.method===m && p()?.path?
    (p()?.version?"v"+p()?.version+" · ":"")+p()?.path:
    label(m==="path"?t.methodPathHint:m==="auto"?t.methodAutoHint:t.methodEnvHint);
  const version=()=>{
    const style=s.remote()?.pathStyle;
    const path=p()?.path;
    return path && p()?.version && samePath(s.path().trim(),path,style==="windows" || style==="posix"?style:undefined)?
      "v"+p()?.version:"—";
  };
  return <View class="gap-2">
    <View class="flex-row flex-wrap items-center justify-between gap-2">
      {p()?<Text class="text-xs text-muted-foreground">{label(t.recommended)}</Text>:null}
      <ProviderCliUpdate state={s}/>
    </View>
    {recommendsCliUpdate(s.vendor(),p()?.version)?<Text class="text-xs text-warn">{label(t.updateRecommended)}</Text>:null}
    {p()?<Text class="text-sm font-semibold text-foreground">{t.heading}</Text>:null}
    {p()?.method?PROVIDER_EXECUTABLE_METHODS.map(m=><View class="gap-1">
      <Button role="radio" testID={"provider-"+m} accessibilityState={{checked:s.method()===m}}
        disabled={s.locked() || (m==="env" && p()?.envValue===undefined && p()?.method!=="env")}
        class={"flex-row items-center gap-2 h-14 px-2 rounded-md hover:bg-accent disabled:opacity-50 "+
          (s.method()===m?"bg-row-selected":"")} tooltip={hint(detail(m))}
        onPress={()=>m==="path"?s.draft.set(s.path()):s.write(m)}>
        <Text class="text-sm text-foreground">{s.method()===m?"◉":"○"}</Text>
        <View class="flex-1 gap-1">
          <Text class="text-xs font-medium text-foreground">{labels[m]}</Text>
          <Text class="text-xs text-muted-foreground truncate">{detail(m)}</Text>
        </View>
      </Button>
      {m==="path" && s.method()==="path"?<View class="flex-row items-center gap-2">
        <Text class="text-xs text-muted-foreground font-mono">{version()}</Text>
        <Input class="flex-1 h-8 border border-input rounded-md px-2 text-xs text-foreground font-mono"
          testID="provider-path-input" disabled={s.locked()} accessibilityLabel={label(t.pathAria)}
          placeholder={label(t.pathPlaceholder)} value={s.path()} onChange={e=>s.draft.set(e.value)} onSubmit={()=>s.write("path")}/>
        <Button testID="provider-browse" class="p-2 rounded-md hover:bg-accent" accessibilityLabel={label(t.browseAria)}
          tooltip={hint(t.browse)} disabled={s.locked() || s.browsing()} onPress={()=>void s.browse()}>
          <Icon name="folder" size={14}/>
        </Button>
      </View>:null}
    </View>):null}
    {p()?.method?<Text class="text-xs text-muted-foreground">{label(p()?.envValue===undefined?t.methodEnvUnset:
      t.methodEnvValue.replace("{{value}}",()=>p()?.envValue??""))}</Text>:null}
    {s.blocked()?<Text class="text-xs text-destructive">{p()?.detail || label(t.notFound)}</Text>:null}
    {p()?.state==="checking"?<Text class="text-xs text-muted-foreground">{t.checking}</Text>:null}
    {p()?.state==="unverified"?<Text class="text-xs text-muted-foreground">{t.unverified}</Text>:null}
    {p()?.warning?<Text class="text-xs text-warn">{p()?.warning}</Text>:null}
    {p() && s.error()?<Text role="alert" class="text-xs text-destructive">{s.error()}</Text>:null}
    {s.remote() && s.browsing() && !s.locked()?<RemoteFolderPicker file target={{store:s.store,machine:s.remote()!}} initial=""
      select={s.picked} cancel={()=>s.browsing.set(false)}/>:null}
  </View>;
}
