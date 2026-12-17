import { cleanup, computed, signal, Text, View } from "nsh";
import { Button, Menu, MenuItem } from "nsh/base";
import { prefillDetected } from "../../../../packages/client/src/components/workspacePages/pluginSettingDetected";
import type { PluginSettingFieldMsg } from "../../../../packages/protocol/src/plugins";
import { sidebarCatalog } from "../../locale";
import { configRequests } from "../../pluginConfig";
import type { KaxStore } from "../../store";
import { Input } from "../../ui/Input";
import { Icon } from "../../ui/icons";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS } from "../../ui/tokens";

const input="h-8 border border-input rounded-md px-2 text-xs text-foreground";
const hint="text-xs text-muted-foreground";
const label="text-xs text-foreground";
type Values=Record<string,string>;
type Phase="loading"|"ready"|"saving"|"saved"|"readFailed"|"saveFailed";

export function PluginSettingsForm(props:{store:KaxStore;machine:string;origin:"local"|"relay";pluginId:string;fields:PluginSettingFieldMsg[]}) {
  const store=props.store;
  const read=configRequests(store);
  const copy=computed(()=>sidebarCatalog(store.settings().locale));
  const t=()=>copy().workspace.pluginStore;
  const localize=(text:string,map?:Record<string,string>)=>map?.[copy().language]??map?.[copy().language.split("-")[0]!]??text;
  const values=signal<Values>({});
  const drafts=signal<Values>({});
  const clear=signal<string[]>([]);
  const secrets=signal<string[]>([]);
  const filled=signal<ReadonlySet<string>>(new Set());
  const detected=signal<Record<string,string[]>>({});
  const phase=signal<Phase>("loading");
  const error=signal("");
  const writable=()=>!store.pluginWriteBlock(props.origin,props.machine);
  const locked=()=>!writable() || ["loading","saving","readFailed"].includes(phase());
  let live=true;
  cleanup(()=>{live=false;});
  function changed(){
    phase.set("ready");
    error.set("");
  }
  async function submit(save:boolean) {
    if(!live || save && locked())return;
    phase.set(save?"saving":"loading");
    error.set("");
    const updates:Values={};
    const changes:Record<string,string|null>={};
    if(save)for(const f of props.fields){
      // Writes are partial: resending a retired choice would fail daemon validation.
      if(f.kind!=="secret"){
        const value=get(values(),f.key);
        if(f.kind==="select" && value && !f.options?.some(o=>o.value===value))continue;
        updates[f.key]=value;
      }
      else if(get(drafts(),f.key))changes[f.key]=drafts()[f.key]!;
      else if(clear().includes(f.key))changes[f.key]=null;
    }
    try{
      const result=await read(props.origin,props.machine,props.pluginId,save?
        {values:updates,secrets:Object.keys(changes).length?changes:undefined}:undefined);
      if(!live)return;
      const next=save?{values:result.values,filled:new Set<string>()}:prefillDetected(props.fields,result.values,result.detected);
      values.set(next.values);
      filled.set(next.filled);
      if(!save || result.detected)detected.set(result.detected??{});
      secrets.set(result.secretsSet);
      drafts.set({});
      clear.set([]);
      phase.set(save?"saved":"ready");
    }catch(e){
      if(!live)return;
      error.set(e instanceof Error?e.message:String(e));
      phase.set(save?"saveFailed":"readFailed");
    }
  }
  function get(record:Values,key:string){return Object.hasOwn(record,key)?record[key]!:"";}
  function field(f:PluginSettingFieldMsg) {
    const key=f.key;
    const id="plugin-setting-"+props.pluginId+"-"+key;
    const name=()=>localize(f.label,f.labels);
    const value=()=>get(values(),key);
    const secret=f.kind==="secret";
    const set=()=>secrets().includes(key);
    const choice=()=>f.options?.find(o=>o.value===value());
    function choose(v:string){
      if(locked())return;
      changed();
      if(secret && v)clear.update(keys=>keys.filter(k=>k!==key));
      (secret?drafts:values).update(prev=>({...prev,[key]:v}));
      filled.update(prev=>{const next=new Set(prev);next.delete(key);return next;});
    }
    const paths=()=>{
      const found=Object.hasOwn(detected(),key)?detected()[key]!:[];
      return found.length===1 && value()===found[0]?[]:found;
    };
    return <View class="gap-1">
      <Text class={label}>{name()}</Text>
      {f.kind==="select"?<Menu popupClass={MENU_POPUP_CLASS} placement="bottom"
        trigger={<Button class={input+" flex-row items-center justify-between"} disabled={locked()} testID={id} accessibilityLabel={name()}>
          <Text class={label}>{choice()?localize(choice()!.label,choice()!.labels):value()||"\u2014"}</Text>
          <Icon name="chevronDown" size={12}/>
        </Button>}>
        <MenuItem class={MENU_ITEM_CLASS} onSelect={()=>choose("")}><Text class={label}>{"\u2014"}</Text></MenuItem>
        {f.options?.map(o=><MenuItem class={MENU_ITEM_CLASS} onSelect={()=>choose(o.value)}>
          <Text class={label}>{localize(o.label,o.labels)}</Text></MenuItem>)}
        {value() && !choice()?<MenuItem class={MENU_ITEM_CLASS} onSelect={()=>choose(value())}><Text class={label}>{value()}</Text></MenuItem>:null}
      </Menu>:<Input testID={id} class={input} masked={secret} autoComplete="off" disabled={locked()}
        accessibilityLabel={name()} value={secret?get(drafts(),key):value()} onChange={e=>choose(e.value)}
        placeholder={secret && set()?"\u2022".repeat(8):f.placeholder}/>}
      {secret?<Text class={hint}>{set()?t().secretSet:t().secretUnset}</Text>:null}
      {secret && set()?<Button testID={"clear-"+key} role="checkbox" disabled={locked()}
        accessibilityState={{checked:clear().includes(key)}} class="flex-row gap-2 items-center"
        onPress={()=>{
          changed();
          if(!clear().includes(key))drafts.update(prev=>({...prev,[key]:""}));
          clear.update(keys=>keys.includes(key)?keys.filter(k=>k!==key):[...keys,key]);
        }}>
        <Icon name={clear().includes(key)?"check":"circle"} size={14}/><Text class={hint}>{t().secretClear}</Text>
      </Button>:null}
      {filled().has(key)?<Text class={hint}>{t().detectedFilled}</Text>:null}
      {f.kind==="text" && paths().length?<View class="gap-1">
        <Text class={hint}>{t().detectedChoose}</Text>
        {paths().map((path,i)=><Button testID={"detected-"+key+"-"+i} disabled={locked()}
          class={"border rounded-md py-1.5 px-2 "+(path===value()?"border-primary":"border-input hover:bg-accent")}
          accessibilityState={{selected:path===value()}} onPress={()=>choose(path)}>
          <Text class={label+" font-mono"}>{path}</Text>
        </Button>)}
      </View>:null}
      {f.description?<Text class={hint}>{localize(f.description,f.descriptions)}</Text>:null}
    </View>;
  }
  void submit(false);
  return <View class="gap-3 p-2">
    {props.fields.map(field)}
    {!writable()?<Text class={hint}>{store.searchOffline(props.origin,props.machine)?t().refusedOffline:t().settingsReadOnly}</Text>:null}
    <View class="flex-row items-center gap-3">
      <Button testID="save-config" disabled={locked()} class="h-8 px-3 rounded-md bg-primary justify-center disabled:opacity-40" onPress={()=>void submit(true)}>
        <Text class="text-xs text-primary-foreground">{phase()==="saving"?t().settingsSaving:t().settingsSave}</Text>
      </Button>
      {phase()==="loading"?<Text class={hint}>{t().settingsLoading}</Text>:null}
      {phase()==="saved"?<Text class={hint}>{t().settingsSaved}</Text>:null}
      {phase()==="readFailed"?<Button testID="config-retry" class={input+" justify-center"} onPress={()=>void submit(false)}>
        <Text class={label}>{t().retry}</Text>
      </Button>:null}
      {error()?<Text class="flex-1 text-xs text-destructive" role="alert">
        {(phase()==="readFailed"?t().settingsReadFailed:t().settingsFailed).replace("{{message}}",()=>error())}
      </Text>:null}
    </View>
  </View>;
}
