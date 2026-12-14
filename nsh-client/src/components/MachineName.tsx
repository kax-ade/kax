import { signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { renameBlock } from "../../../packages/client/src/components/machine/renameBlock";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import { connection } from "../../../packages/client/src/i18n/catalogs/en/connection";
import type { KaxStore } from "../store";
import type { MachineSettingsRequest } from "../types";

const t=machine.settings;
const button="rounded-md border border-input px-3 h-8 justify-center hover:bg-accent disabled:opacity-40";
const messages={
  "machine.settings.renameLocal":t.renameLocal,
  "machine.settings.renameUnsupported":t.renameUnsupported,
  "machine.settings.renameDenied":t.renameDenied,
  "machine.settings.accessChecking":t.accessChecking,
  "machine.settings.accessUnknown":t.accessUnknown,
  "connection.relayOffline.controlTooltip":connection.relayOffline.controlTooltip,
};

export function MachineName(props:{store:KaxStore;request:MachineSettingsRequest}) {
  const store=props.store;
  const req=props.request;
  const id=req.machineId;
  const sameAccount=()=>req.relay?.url===store.relayUrl() &&
    req.relay?.accountId===store.relayAccountId();
  const row=()=>sameAccount()?store.remoteMachines().find(m=>m.machineId===id):undefined;
  const online=()=>sameAccount() && store.relayState()==="connected";
  const current=()=>row()?.name || req.machineName;
  const draft=signal<string|null>(null);
  const value=()=>draft() ?? current();
  const busy=signal(false);
  const error=signal("");
  const saved=signal(false);
  const block=()=>!sameAccount() || !row() ? {key:"connection.relayOffline.controlTooltip" as const,retry:false} :
    renameBlock(store.shared.machineAccess(id),store.shared.manageable().has(id),!!row()?.defaultName,!online());
  const locked=()=>busy() || !!block() || !row();
  const changed=()=>!!value().trim() && value().trim()!==current();
  async function submit(reset=false) {
    if (locked() || (reset?!row()?.nameOverridden:!changed())) return;
    busy.set(true);
    error.set("");
    saved.set(false);
    try {
      if (!await store.renameMachine(req,reset?null:value().trim())) return;
      draft.set(null);
      saved.set(true);
    } catch (err) {error.set(err instanceof Error?err.message:String(err));}
    finally {busy.set(false);}
  }
  return <View class="gap-2">
    <Text class="text-xs text-muted-foreground">{t.nameLabel}</Text>
    <View class="flex-row items-center gap-2 flex-wrap">
      <Input testID="machine-name" accessibilityLabel={t.nameAria} class="flex-1 min-w-32 max-w-xs h-8 rounded-md border border-input px-2 text-sm text-foreground"
        value={value()} disabled={locked()} onChange={e=>{draft.set(e.value);saved.set(false);error.set("");}}
        onSubmit={()=>void submit()}/>
      <Button testID="rename-machine" class={button} accessibilityLabel={t.renameAria} disabled={locked() || !changed()}
        onPress={()=>void submit()}><Text class="text-xs text-foreground">{t.rename}</Text></Button>
      {row()?.nameOverridden?<Button testID="reset-machine-name" class={button} accessibilityLabel={t.resetNameAria}
        disabled={locked()} onPress={()=>void submit(true)}><Text class="text-xs text-foreground">{t.resetName}</Text></Button>:null}
    </View>
    <Text class="text-xs text-muted-foreground">{row()?.defaultName ?
      (row()?.nameOverridden?t.nameHintOverridden:t.nameHintFollowing).replace("{{default}}",()=>row()!.defaultName!) : t.nameHintUnknown}</Text>
    {block()?<Text accessibilityLiveRegion="polite" class="text-xs text-muted-foreground">{messages[block()!.key]}</Text>:null}
    {block()?.retry && online()?<Button class={button+" self-start"} disabled={store.shared.checkingAccess()}
      onPress={()=>void store.shared.loadAccess()}><Text class="text-xs text-foreground">{t.accessRetry}</Text></Button>:null}
    {error()?<Text role="alert" accessibilityLabel={t.renameErrorAria} class="text-xs text-destructive">{error()}</Text>:null}
    {saved()?<Text accessibilityLiveRegion="polite" class="text-xs text-muted-foreground">{t.renameSaved}</Text>:null}
  </View>;
}
