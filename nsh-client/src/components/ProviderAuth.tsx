import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { Button, Switch } from "nsh/base";
import { Input } from "../ui/Input";
import { MachineProvider, MachineProviderVersionsField, type ProviderProfile, type ProviderProfileInput } from "../../../packages/protocol/src/binding";
import { MachineProviderModelsDiscovered } from "../../../packages/protocol/src/events";
import { providerCan } from "../../../packages/protocol/src/providers";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import { providerLabel } from "../ui/ProviderIcon";
import type { providerPrograms } from "./ProviderExecutable";

const t=machine.providers.auth;
const summaries=machine.providers.progressSummaries;
const muted="text-xs text-muted-foreground";
const normal="text-xs text-foreground";
const button="rounded-md border border-border px-2 py-1 hover:bg-accent disabled:opacity-50";
const modes=["settings-file","cli","profile"] as const;
const referenceKeys=new Map([["account.email",t.keyAccountEmail],["account.name",t.keyAccountName],
  ["account.organization",t.keyAccountOrganization],["provider.name",t.keyProviderName],
  ["provider.baseUrl",t.keyProviderBaseUrl],["provider.envKey",t.keyProviderEnvKey]]);
const supplies=(p?:{baseUrl?:string;hasToken:boolean})=>!!(p?.baseUrl?.trim() || p?.hasToken);
type State=ReturnType<typeof providerPrograms>;

function snapshot(msg:Record<string,unknown>|null,vendor:string) {
  if (!msg || !Array.isArray(msg.providers)) return;
  const row=msg.providers.find(p=>p?.vendor===vendor);
  const parsed=MachineProvider.safeParse(row??{vendor,mode:"cli"});
  const versions=MachineProviderVersionsField.safeParse(msg.providerVersions);
  if (!parsed.success || !versions.success) return;
  const expectedVersion=versions.data?.find(v=>v.vendor===vendor)?.version;
  if (versions.data && !expectedVersion) return;
  return {...parsed.data,expectedVersion};
}
type Config=NonNullable<ReturnType<typeof snapshot>>;

function current(p:Config,label:string,readsFile:boolean) {
  const replace=(text:string)=>text.replaceAll("{{vendor}}",label);
  const file=p.mode==="settings-file";
  if (file && !p.settingsFile) return replace(readsFile?t.activeSettingsFileUnknown:t.referenceNone);
  if (!modes.some(mode=>mode===p.mode)) return replace(t.activeUnknownMode);
  const profile=p.profiles.find(item=>item.id===p.activeProfileId);
  const data=file?p.settingsFile:profile;
  if (p.mode!=="cli" && supplies(data)) {
    const lines=file?[]:[t.keyProfile+": "+profile!.name];
    lines.push(t.keyProviderBaseUrl+": "+(data!.baseUrl || replace(t.endpointDefault)),
      t.keyCredential+": "+(data!.hasToken?t.credentialPresent:t.credentialNone));
    const paths=p.settingsFile?.paths;
    if (file && paths?.length) lines.push((paths.length===1?t.settingsFilePath_one:t.settingsFilePath_other).replace("{{paths}}",paths.join(", ")));
    return lines.join("\n");
  }
  const ref=p.reference;
  const lines=p.mode==="cli"?[]:[replace(t.activeSuppliesNothing)];
  if (!ref) lines.push(replace(readsFile?t.referenceUnknown:t.referenceNone));
  else if (!ref.entries.length) lines.push(replace(ref.detail?t.referenceUnreadable.replace("{{detail}}",ref.detail):t.referenceEmpty));
  else {
    for (const entry of ref.entries) lines.push((referenceKeys.get(entry.key)??entry.key)+": "+entry.value);
    if (ref.path) lines.push(t.referencePath.replace("{{path}}",ref.path));
  }
  return lines.join("\n");
}

function authEditor(s:State) {
  const {store,host,vendor}=s;
  const key=computed(()=>{
    const h=host();
    return h && JSON.stringify([h.origin,h.id,store.pluginContext(h.origin),vendor()]);
  });
  const data=computed(()=>snapshot(s.providerReply(),vendor()));
  const label=(str:string)=>str.replaceAll("{{vendor}}",providerLabel(vendor()));
  const name=signal(""),baseUrl=signal(""),token=signal(""),models=signal("");
  const adding=signal(false),saving=signal(false),probing=signal(false),asking=signal("");
  const error=signal(""),report=signal({id:"",text:""});
  const locked=()=>s.locked() || saving() || !data();
  const pending=new Map<string,{timer:ReturnType<typeof setTimeout>;done:()=>void;receive:(msg:Record<string,unknown>)=>void;fail:(message:string)=>void}>();
  function reset() {
    for (const task of pending.values()) clearTimeout(task.timer);
    pending.clear();
    adding.set(false);saving.set(false);probing.set(false);asking.set("");
    name.set("");baseUrl.set("");token.set("");models.set("");
    error.set("");report.set({id:"",text:""});
  }
  let scope=untracked(key);
  effect(()=>{
    const next=key();
    if (next!==scope) {scope=next;untracked(reset);}
  });
  cleanup(reset);
  cleanup(store.onProviderControl((origin,msg)=>{
    const h=host();
    if (!h || scope!==key() || h.origin!==origin || (origin==="relay" && h.id!==msg.sourceMachineId) ||
      typeof msg.requestId!=="string") return;
    const task=pending.get(msg.requestId);
    if (!task) return;
    pending.delete(msg.requestId);
    clearTimeout(task.timer);
    task.done();
    if (msg.type==="session.event") {
      const event=msg.event as {data?:{message?:string}};
      task.fail(event?.data?.message || "Provider request failed.");
    } else task.receive(msg);
  }));
  function request(action:object,done:()=>void,receive:(msg:Record<string,unknown>)=>void,fail:(message:string)=>void,ms=15000) {
    const h=host();
    if (!h || scope!==key() || s.locked()) {done();fail("Machine unavailable.");return;}
    error.set("");
    try {
      const id=store.providerAuth(h.origin,h.id,vendor(),JSON.stringify(action));
      const timer=setTimeout(()=>{
        pending.delete(id);done();fail("Provider request timed out.");
      },ms);
      pending.set(id,{timer,done,receive,fail});
    } catch {
      done();
      // Only show known-safe access errors, not a native error containing the payload.
      fail(store.machineWriteBlock(h.origin,h.id) || "Could not send the provider request.");
    }
  }
  function save(action:object,success?:()=>void) {
    if (locked()) return;
    saving.set(true);
    const failed=(message:string)=>{error.set(message);s.read();};
    request(action,()=>saving.set(false),msg=>{
      if (msg.type!=="machine.providers.result" || !snapshot(msg,vendor())) return failed("Invalid provider response.");
      s.providerReply.set(msg);
      success?.();
      // Refill the shared endpoint cache and supersede any in-flight read.
      s.read();
    },failed);
  }
  function write(p:Config,changes:{profiles?:ProviderProfile[];mode?:string;activeProfileId?:string}={},success?:()=>void) {
    const profiles=changes.profiles??p.profiles;
    const mode=changes.mode??p.mode;
    let chosen=changes.activeProfileId??p.activeProfileId;
    if (mode==="profile" && !profiles.some(item=>item.id===chosen)) chosen=profiles.find(supplies)?.id;
    save({action:"write",mode,activeProfileId:chosen || undefined,expectedVersion:p.expectedVersion,
      profiles:profiles.map(({id,name,models,baseUrl})=>({id,name,models,baseUrl}))},success);
  }
  function add() {
    const p=data();
    if (!p || locked()) return;
    const title=name().trim() || providerLabel(vendor())+" "+(p.profiles.length+1);
    if (p.profiles.some(item=>item.name===title)) {error.set(label(t.duplicate).replace("{{name}}",title));return;}
    const profile:ProviderProfileInput={id:"p-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,8),
      name:title,baseUrl:baseUrl().trim() || undefined,token:token().trim() || undefined,
      models:models().split(",").map(m=>m.trim()).filter(Boolean)};
    save({action:"write",mode:p.mode,activeProfileId:p.activeProfileId,expectedVersion:p.expectedVersion,
      profiles:[...p.profiles.map(({id,name,models,baseUrl})=>({id,name,models,baseUrl})),profile]},
      ()=>{name.set("");baseUrl.set("");models.set("");token.set("");});
  }
  function probe() {
    if (locked() || probing() || !data()?.probe || data()?.probe?.state==="probing") return;
    probing.set(true);
    const failed=(message:string)=>error.set(label(t.testFailed).replace("{{detail}}",message));
    request({action:"probe"},()=>probing.set(false),msg=>{
      if (msg.type!=="machine.providers.result" || !snapshot(msg,vendor())) return failed("Invalid test response.");
      // A long-running test may return after a settings edit. Read the latest snapshot.
      s.read();
    },failed,120000);
  }
  function discover(p:Config,profile:ProviderProfile) {
    if (locked() || asking() || !profile.baseUrl?.trim()) return;
    asking.set(profile.id);
    report.set({id:"",text:""});
    const failed=(message:string)=>error.set(t.discoverFailed.replace("{{message}}",message));
    request({action:"discover",profileId:profile.id},()=>asking.set(""),msg=>{
      const result=MachineProviderModelsDiscovered.safeParse(msg);
      if (!result.success || result.data.vendor!==vendor() || result.data.profileId!==profile.id) return failed("Unexpected endpoint reply.");
      const {modelIds,reported,endpoint}=result.data;
      if (locked() || JSON.stringify(data()?.profiles)!==JSON.stringify(p.profiles) || data()?.mode!==p.mode ||
          data()?.activeProfileId!==p.activeProfileId || data()?.expectedVersion!==p.expectedVersion)
        return failed("Settings changed. Ask the endpoint again.");
      const count=modelIds.length;
      const text=(reported>count?t.discoveredTruncated:count===1?t.discovered_one:t.discovered_other)
        .replace("{{endpoint}}",endpoint).replace("{{reported}}",String(reported)).replace("{{count}}",String(count));
      write(p,{profiles:p.profiles.map(item=>item.id===profile.id?{...item,models:modelIds}:item)},
        ()=>report.set({id:profile.id,text}));
    },failed,30000);
  }
  const verdict=computed(()=>{
    const probe=data()?.probe;
    if (probing() || probe?.state==="probing") return label(t.testRunning);
    if (!probe) return t.testUnsupported;
    if (probe.state==="pass") return t.testPass.replace("{{route}}",probe.route).replace("{{at}}",probe.checkedAt??"");
    if (probe.state==="fail") return t.testFail.replace("{{route}}",probe.route).replace("{{reason}}",probe.error??"");
    return t.testUntested;
  });
  return {data,label,name,baseUrl,models,token,adding,asking,probing,saving,locked,error,report,write,add,discover,save,probe,verdict};
}

export function ProviderAuth(props:{state:State;onBusy?:(busy:boolean)=>void}) {
  const s=props.state;
  const a=authEditor(s);
  if (props.onBusy) {
    effect(()=>props.onBusy?.(a.saving() || a.probing() || !!a.asking()));
    cleanup(()=>props.onBusy?.(false));
  }
  const {data,label,locked}=a;
  const file=()=>providerCan(s.vendor(),"readsSettingsFile");
  const show=computed(()=>!!data());
  const fields=[
    {id:"name",value:a.name,title:t.nameLabel,hint:t.namePlaceholder},
    {id:"url",value:a.baseUrl,title:t.baseUrlLabel,hint:t.baseUrlPlaceholder},
    {id:"token",value:a.token,title:t.tokenLabel,hint:t.tokenPlaceholder},
    {id:"models",value:a.models,title:t.modelsLabel,hint:t.modelsPlaceholder},
  ];
  return <View class="gap-2 border-b border-border pb-3">
    <Text class="text-sm font-semibold text-foreground">{t.heading}</Text>
    {!show()?<Text class={muted}>This machine did not return complete provider settings.</Text>:
    <View class="gap-2">
      <Text class={normal}>{label(t.activeHeading)}</Text>
      <View class="rounded-md bg-muted gap-2 p-2">
        <Text class={normal}>{current(data()!,providerLabel(s.vendor()),file())}</Text>
        <View class="flex-row items-center gap-2">
          <Text accessibilityLiveRegion="polite" class={data()?.probe?.state==="fail"?"text-xs text-destructive flex-1":"text-xs text-muted-foreground flex-1"}>{a.verdict()}</Text>
          {data()?.probe && !s.locked()?<Button testID="auth-test" class={button} disabled={locked() || a.probing() || data()?.probe?.state==="probing"}
            onPress={a.probe}><Text class={normal}>{t.test}</Text></Button>:null}
        </View>
      </View>
      {modes.map(mode=>{
        const disabled=()=>mode==="settings-file"?!file():mode==="profile" && !data()?.profiles.some(supplies);
        const detail=()=>{
          if (mode==="cli") return label(t.modeCliHint);
          if (mode==="profile") return disabled()?t.modeProfileNeedsOne:t.modeProfileHint;
          if (disabled()) return t.modeSettingsFileNone;
          const paths=data()?.settingsFile?.paths??[];
          return label(!paths.length?t.modeSettingsFileHint:paths.length===1?t.modeSettingsFileHintAt_one:t.modeSettingsFileHintAt_other)
            .replace("{{paths}}",paths.join(", "));
        };
        return <Button testID={"auth-"+mode} selected={mode===data()?.mode} disabled={locked() || disabled()}
          class="p-2 gap-1 rounded-md hover:bg-muted selected:bg-accent disabled:opacity-60" onPress={()=>a.write(data()!,{mode})}>
          <Text class={normal}>{(mode===data()?.mode?"◉  ":"○  ")+(mode==="cli"?t.modeCli:mode==="profile"?t.modeProfile:t.modeSettingsFile)}</Text>
          <Text class={muted}>{detail()}</Text>
        </Button>;
      })}
      {data() && !modes.some(mode=>mode===data()?.mode)?<Text class={muted}>{t.modeUnknown.replace("{{mode}}",data()!.mode)}</Text>:null}
      <Text class={normal}>{t.profilesHeading}</Text>
      {data()?.profiles.length || a.adding()?<Text class={muted}>{t.profilesLead}</Text>:null}
      {data()?.profiles.map(p=><View class="rounded-md bg-muted p-2 gap-1">
        <View class="flex-row items-center gap-2">
          <Button testID={"auth-select-"+p.id} class="flex-1 gap-1" disabled={locked()} selected={data()?.activeProfileId===p.id}
            accessibilityLabel={label(t.selectAria).replace("{{name}}",p.name)} onPress={()=>a.write(data()!,{activeProfileId:p.id})}>
            <Text class={normal}>{(data()?.activeProfileId===p.id?"◉  ":"○  ")+p.name}</Text>
            {p.baseUrl?<Text class={muted}>{p.baseUrl}</Text>:null}
            <Text class={muted}>{(p.hasToken?t.tokenSet:t.tokenMissing)+" · "+(p.models.length?t.profileModels.replace("{{models}}",p.models.join(", ")):t.profileModelsNone)}</Text>
          </Button>
          <Button testID={"auth-ask-"+p.id} class={button} disabled={locked() || !!a.asking() || !p.baseUrl?.trim()}
            accessibilityLabel={t.discoverAria.replace("{{name}}",p.name)} onPress={()=>a.discover(data()!,p)}>
            <Text class={normal}>{a.asking()===p.id?t.discovering:t.discover}</Text>
          </Button>
          <Button testID={"auth-remove-"+p.id} class={button} disabled={locked()}
            accessibilityLabel={label(t.removeAria).replace("{{name}}",p.name)}
            onPress={()=>a.write(data()!,{profiles:data()!.profiles.filter(item=>item.id!==p.id),activeProfileId:data()?.activeProfileId===p.id?"":undefined})}>
            <Text class={normal}>{t.remove}</Text>
          </Button>
        </View>
        {!p.baseUrl?.trim()?<Text class={muted}>{t.discoverNeedsUrl}</Text>:null}
        {a.report().id===p.id?<Text accessibilityLiveRegion="polite" class={muted}>{a.report().text}</Text>:null}
      </View>)}
      <Text class={muted}>{data()?.profiles.length?t.discoverLead.replace("{{machine}}",s.remote()?.name || s.host()?.id || "this machine"):label(t.profilesEmpty)}</Text>
      {!a.adding()?<Button class={button+" self-start"} testID="auth-open" disabled={locked()} onPress={()=>a.adding.set(true)}>
        <Text class={normal}>{t.addHeading}</Text>
      </Button>:<View class="gap-1">
        <Text class={normal}>{t.addHeading}</Text>
        <View class="flex-row flex-wrap gap-2 items-end">
          {fields.map(f=><View class="gap-1 flex-1 min-w-36">
            <Text class={normal}>{f.title}</Text>
            <Input testID={"auth-"+f.id} accessibilityLabel={f.title} masked={f.id==="token"}
              class="h-8 rounded-md px-2 border border-border text-xs text-foreground" value={f.value()} placeholder={f.hint}
              disabled={locked()} onChange={e=>f.value.set(e.value)} onSubmit={a.add}/>
          </View>)}
          <Button class={button} testID="auth-add" disabled={locked()} onPress={a.add}><Text class={normal}>{t.add}</Text></Button>
        </View>
        <Text class={muted}>{t.tokenHint}</Text>
        <Text class={muted}>{t.modelsHint}</Text>
      </View>}
      {a.error()?<Text role="alert" class="text-xs text-destructive">{a.error()}</Text>:null}
      {data()?.mode==="profile" && supplies(data()?.profiles.find(p=>p.id===data()?.activeProfileId))?<Text class={muted}>{label(t.inUse)}</Text>:null}
      {data()?.mode==="settings-file" && file() && supplies(data()?.settingsFile)?<Text class={muted}>{label(t.settingsFileInUse)}</Text>:null}
      {s.vendor()==="claude" && data()?.progressSummaries!==undefined?<View class="gap-1">
        <View class="flex-row items-center gap-2">
          <Switch testID="auth-summaries" checked={!!data()?.progressSummaries} disabled={locked()} accessibilityLabel={summaries.aria}
            trackClass="w-9 h-5 rounded-full bg-muted checked:bg-primary p-0.5 disabled:opacity-40"
            thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-4" onChange={e=>a.save({action:"summaries",enabled:e.checked})}/>
          <Text class={normal}>{summaries.label}</Text>
        </View>
        <Text class={muted}>{summaries.hint}</Text>
      </View>:null}
    </View>}
  </View>;
}
