import { effect, keymap, Text, View } from "nsh";
import { Button, Dialog, Menu, MenuItem } from "nsh/base";
import { Input } from "../../ui/Input";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import { Icon, MenuCheck, type IconName } from "../../ui/icons";
import { ProviderIcon } from "../../ui/ProviderIcon";
import { COMPOSER_PILL, MENU_ITEM_CLASS, MENU_POPUP_CLASS } from "../../ui/tokens";

const l = session.branch;
type Option = {id:string; label:string; disabled?:boolean};

function Picker(p:{id:string; aria:string; icon?:IconName; value:string; label:string; options:Option[]; working?:(vendor:string)=>boolean;
  disabled:boolean; choose:(id:string)=>void}) {
  return <Menu placement="bottom" align="start" offset={4} popupClass={MENU_POPUP_CLASS+" w-[290px]"}
    trigger={<Button testID={"branch-"+p.id} accessibilityLabel={p.aria} class={COMPOSER_PILL+" max-w-[256px]"}
      disabled={p.disabled || !p.options.length}>
      {p.icon ? <Icon name={p.icon} size={14} tone="muted"/> : <ProviderIcon vendor={p.value} working={p.working?.(p.value)}/>}
      <Text class="text-xs text-foreground shrink truncate">{p.label}</Text>
      <Icon name="chevronDown" size={13} tone="muted"/>
    </Button>}>
    {p.options.map(row=><MenuItem class={MENU_ITEM_CLASS} disabled={p.disabled || row.disabled}
      testID={"branch-"+p.id+"-"+row.id} onSelect={()=>p.choose(row.id)}>
      <MenuCheck selected={p.value === row.id}/>
      {p.working?<ProviderIcon vendor={row.id} working={p.working(row.id)}/>:null}
      <Text class="text-xs text-popover-foreground flex-1 truncate">{row.label}</Text>
    </MenuItem>)}
  </Menu>;
}

export function BranchDialog(props:{store:KaxStore}) {
  const b = props.store.branch;
  const modelLabel=()=>{
    const row=b.resolved();
    if (!row) return session.transcript.modelPlaceholder;
    return row.longContextId && row.longContextId===b.resolvedId()
      ? session.transcript.longContextPill.replace("{{model}}",()=>row.label) : row.label;
  };
  const working=(vendor:string)=>props.store.providerWorking(b.target()?.origin??"local",b.target()?.machineId,vendor);
  const description = () => !b.intent()?.at ? l.dialogFromLatest :
    b.intent()?.at?.side === "user" ? l.dialogFromPrompt : l.dialogFromMessage;
  const labelPath = (path:string) => b.same() && path === b.intent()?.source.cwd ? path+" ("+l.folderSame+")" : path;
  effect(()=>{
    if (b.intent()) return keymap.bind("mod+enter",b.submit,{when:"always",overFocused:true});
  });
  return <View>
    {b.intent() ? <Dialog open accessibilityLabel={l.dialogTitle} onOpenChange={e=>{if (!e.open) b.close();}}
      backdropClass="bg-black/50" class="m-auto w-[512px] max-w-[94%] bg-background rounded-xl border border-border p-6 gap-4">
      <View class="gap-1">
        <View class="flex-row items-center justify-between">
          <Text class="text-lg font-semibold text-foreground">{l.dialogTitle}</Text>
          <Button class="w-6 h-6 rounded-md items-center justify-center hover:bg-accent" accessibilityLabel="Close"
            disabled={b.busy()} onPress={b.close}><Icon name="x" size={16} tone="muted"/></Button>
        </View>
        <Text class="text-sm text-muted-foreground">{description()}</Text>
      </View>
      <View class="flex-row flex-wrap items-center gap-1.5">
        <Picker id="machine" icon="monitor" aria={l.machineAria} disabled={b.busy()}
          value={b.target()?.machineId ?? ""} label={b.target()?.name ?? l.machineLabel} choose={b.pickMachine}
          options={b.targets().map(t=>({id:t.machineId,label:t.name}))}/>
        <Picker id="provider" aria="Provider" working={working} disabled={b.busy()} value={b.vendor()} label={b.vendor()} choose={b.pickVendor}
          options={["claude","codex","gemini"].map(v=>({id:v,label:v,disabled:!b.selectable(v)}))}/>
        <Picker id="model" icon="cpu" aria="Model" disabled={b.busy()} value={b.resolved()?.id ?? ""}
          label={modelLabel()} choose={v=>b.model.set(v)} options={b.models()}/>
        {b.folders().length ? <Picker id="folder" icon="folderOpen" aria={l.folderAria} disabled={b.busy()}
          value={b.cwd()} label={b.cwd() ? labelPath(b.cwd()) : l.folderPlaceholder} choose={v=>b.cwd.set(v)}
          options={b.folders().map(path=>({id:path,label:labelPath(path)}))}/> :
          <Input testID="branch-path" accessibilityLabel={l.folderAria} placeholder={l.folderPlaceholder}
            disabled={b.busy()} class="px-2 h-7 rounded-md border border-border text-xs text-foreground"
            value={b.cwd()} onChange={e=>b.cwd.set(e.value)}/>}
      </View>
      <Text class="text-xs text-muted-foreground">{b.method()}</Text>
      <View class="gap-1">
        <Text class="text-xs font-medium text-foreground">{l.followUpLabel}</Text>
        <Input testID="branch-follow-up" multiline accessibilityLabel={l.followUpLabel} disabled={b.busy()}
          class="h-[78px] rounded-md border border-border text-sm text-foreground px-2 py-2"
          value={b.followUp()} placeholder={l.followUpPlaceholder} onChange={e=>b.followUp.set(e.value)}/>
      </View>
      {b.error() ? <Text class="text-xs text-destructive">{b.error()}</Text> :
        !b.sourceOnline() ? <Text class="text-xs text-muted-foreground">{l.errorSourceOffline}</Text> :
        !b.selectable(b.vendor()) ? <Text class="text-xs text-muted-foreground">{l.pickTarget}</Text> : null}
      <View class="flex-row justify-end gap-2">
        <Button testID="branch-cancel" class="rounded-md bg-muted px-3 h-8 justify-center hover:bg-accent"
          disabled={b.busy()} onPress={b.close}><Text class="text-xs text-foreground">{l.cancel}</Text></Button>
        <Button testID="branch-submit" class="rounded-md bg-primary px-3 h-8 justify-center disabled:opacity-50"
          disabled={b.busy() || !b.valid()} onPress={b.submit}>
          <Text class="text-xs text-primary-foreground">{b.busy() ? l.submitting : l.submit}</Text>
        </Button>
      </View>
    </Dialog> : null}
  </View>;
}
