import { effect, signal, Text, View } from "nsh";
import { Button, Menu, MenuItem } from "nsh/base";
import { Input } from "../ui/Input";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import { PROVIDER_IDS, providerCan } from "../../../packages/protocol/src/providers";
import type { Vendor } from "../../../packages/protocol/src/primitives";
import type { Host } from "../assistance";
import type { MachineSettingsRequest } from "../types";
import type { KaxStore } from "../store";
import { Icon, MenuCheck } from "../ui/icons";
import { providerLabel } from "../ui/ProviderIcon";
import { MENU_POPUP_CLASS, MENU_ITEM_CLASS } from "../ui/tokens";

const l=machine.promptEnhancement;
const vendors=PROVIDER_IDS.filter(v=>providerCan(v,"promptEnhancement"));
const field="border border-border rounded-md p-2 text-xs text-foreground";
const button="border border-border rounded-md px-3 py-2 hover:bg-accent disabled:opacity-50";

export function PromptSettings(props:{store:KaxStore;request:MachineSettingsRequest}) {
  const {store,request}=props;
  const a=store.assistance;
  const host:Host={origin:request.relay?"relay":"local",machineId:request.machineId};
  const matches=()=>request.relay ? request.relay.accountId===store.relayAccountId() &&
    request.relay.url===store.relayUrl() : request.machineId===(store.daemonInfo()?.machineId || "local");
  const owner=()=>matches() && (!request.relay || store.ownsPromptSettings(request.machineId));
  const snapshot=()=>matches()?a.snapshot(host):undefined;
  const dirty=signal(false);
  const saved=signal(false);
  const saving=signal(false);
  const enabled=signal(false);
  const vendor=signal<Vendor>("claude");
  const custom=signal(false);
  const model=signal("");
  const instruction=signal("");
  const base=signal("");
  const models=()=>store.modelsFor(host.origin,host.machineId,vendor()).filter(m=>m.id!=="default");
  const locked=()=>!owner() || !!a.waiting(host);
  const edit=()=>{dirty.set(true);saved.set(false);};
  const refresh=()=>{if (matches()) a.read(host);};
  refresh();
  effect(()=>{
    if (saving() && !a.waiting(host)) {
      saving.set(false);
      if (!a.error(host)) {saved.set(true);dirty.set(false);}
    }
    const s=snapshot();
    if (!s || dirty()) return;
    base.set(s.version);
    enabled.set(s.settings.enabled);
    vendor.set(s.settings.vendor ?? "claude");
    model.set(s.settings.model ?? "");
    custom.set(!!model() && !models().some(m=>m.id===model()));
    instruction.set(s.settings.instruction ?? "");
  });
  function save() {
    if (locked() || !dirty() || !snapshot() || !base()) return;
    a.read(host,{enabled:enabled(),vendor:vendor(),model:model().trim() || undefined,
      instruction:instruction().trim() || undefined},base());
    saving.set(a.waiting(host)?.write===true);
  }
  return <View class="gap-3">
    <Text class="text-xs text-muted-foreground">{l.hint}</Text>
    {!snapshot()?<Text class="text-xs text-muted-foreground">{a.waiting(host)?l.checking:l.unsupported}</Text>:<>
      {!owner()?<Text class="text-xs text-muted-foreground">{l.denied}</Text>:null}
      <Button class="flex-row items-center gap-2" selected={enabled()} disabled={locked()} testID="prompt-enabled"
        onPress={()=>{edit();enabled.set(!enabled());}}>
        <View class="border border-border rounded h-5 w-5 items-center justify-center"><MenuCheck selected={enabled()}/></View>
        <Text class="text-sm text-foreground">{l.enabled}</Text>
      </Button>
      <View class="flex-row gap-2">
        <View class="flex-1 gap-1">
          <Text class="text-xs text-muted-foreground">{l.provider}</Text>
          <Menu placement="bottom" popupClass={MENU_POPUP_CLASS+" w-44"} trigger={
            <Button testID="prompt-vendor" disabled={locked()} class={button+" flex-row items-center"}>
              <Text class="text-xs text-foreground flex-1">{providerLabel(vendor())}</Text><Icon name="chevronDown" size={12}/>
            </Button>}>
            {vendors.map(v=><MenuItem class={MENU_ITEM_CLASS} onSelect={()=>{
              if (vendor()!==v) {edit();vendor.set(v);custom.set(false);model.set("");}
            }}><Text class="text-xs text-popover-foreground">{providerLabel(v)}</Text></MenuItem>)}
          </Menu>
        </View>
        <View class="flex-1 gap-1">
          <Text class="text-xs text-muted-foreground">{l.model}</Text>
          <Menu placement="bottom" popupClass={MENU_POPUP_CLASS+" w-52"} trigger={
            <Button testID="prompt-model" disabled={locked()} class={button+" flex-row items-center"}>
              <Text class="text-xs text-foreground flex-1 truncate">{custom()?l.modelCustom:model() || l.modelDefault}</Text>
              <Icon name="chevronDown" size={12}/>
            </Button>}>
            {[{id:"",label:l.modelDefault},...models(),{id:null,label:l.modelCustom}].map(m=>
              <MenuItem class={MENU_ITEM_CLASS} onSelect={()=>{edit();custom.set(m.id===null);model.set(m.id ?? "");}}>
                <Text class="text-xs text-popover-foreground">{m.label}</Text></MenuItem>)}
          </Menu>
        </View>
      </View>
      {custom()?<Input class={field} disabled={locked()} maxLength={200} accessibilityLabel={l.customAria}
        placeholder={l.customPlaceholder} value={model()} onChange={v=>{edit();model.set(v.value);}}/>:null}
      <Text class="text-xs text-muted-foreground">{l.instruction}</Text>
      <Input class={field+" h-20"} disabled={locked()} maxLength={2000} multiline testID="prompt-instruction"
        placeholder={l.instructionPlaceholder} value={instruction()} onChange={v=>{edit();instruction.set(v.value);}}/>
      {dirty() && base()!==snapshot()?.version && !saving()?<View class="gap-1">
        <Text class="text-xs text-destructive">These settings changed on the machine. Reload to replace your edits.</Text>
        <Button class={button} onPress={()=>dirty.set(false)}><Text class="text-xs text-foreground">Reload</Text></Button>
      </View>:null}
      <View class="flex-row items-center gap-2">
        <Button testID="prompt-save" class={button} disabled={locked() || !dirty() || base()!==snapshot()?.version} onPress={save}>
          <Text class="text-xs text-foreground">{l.save}</Text>
        </Button>
        {saved()?<Text class="text-xs text-foreground">{l.saved}</Text>:null}
        <Text class="text-xs text-muted-foreground flex-1">{snapshot()?.ready?l.ready:snapshot()?.blocked==="provider-missing"?
          l.blockedProviderMissing.replace("{{provider}}",providerLabel(vendor())):snapshot()?.blocked==="no-model"?l.blockedNoModel:""}</Text>
      </View>
    </>}
    {a.error(host)?<>
      <Text class="text-xs text-destructive">{a.error(host)}</Text>
      <Button class={button} onPress={refresh}><Text class="text-xs text-foreground">{l.retry}</Text></Button>
    </>:null}
  </View>;
}
