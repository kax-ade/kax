import { cleanup, effect, signal, Text, untracked, View } from "nsh";
import { MachineNameResult } from "../../../packages/protocol/src/events";
import { Button } from "nsh/base";
import { Input } from "../ui/Input";
import { renameBlock } from "../../../packages/client/src/components/machine/renameBlock";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import { connection } from "../../../packages/client/src/i18n/catalogs/en/connection";
import type { KaxStore } from "../store";
import type { MachineSettingsRequest } from "../types";

const t=machine.settings;
const button="rounded-md border border-input px-3 h-8 justify-center hover:bg-accent disabled:opacity-40";

export function DefaultMachineName(props:{store:KaxStore;request:MachineSettingsRequest}) {
  const store=props.store;
  const req=props.request;
  const origin=req.relay?"relay":"local";
  const target=()=>{
    if (req.relay) {
      if (req.relay.url===store.relayUrl() && req.relay.accountId===store.relayAccountId() &&
          store.relayState()==="connected") return req.machineId;
    } else if (store.connectionState()==="connected") {
      const id=store.daemonInfo()?.machineId;
      if (id && (req.machineId==="local" || req.machineId===id)) return id;
    }
  };
  const canEdit=()=>origin==="local" || store.shared.manageable().has(req.machineId);
  const name=signal("");
  const hostname=signal("");
  const version=signal("");
  const busy=signal(false);
  const saved=signal(false);
  const error=signal("");
  const locked=()=>!canEdit() || busy() || !target() || !version();
  let pending:{request:string;machine:string;write:boolean;timer:ReturnType<typeof setTimeout>}|undefined;
  function finish() {
    if (pending) clearTimeout(pending.timer);
    pending=undefined;
    busy.set(false);
  }
  function send(write:boolean) {
    const id=target();
    if (!id || pending || (write && locked())) return;
    busy.set(true);
    saved.set(false);
    if (write) error.set("");
    try {
      const request=store.machineName(origin,id,write?name().trim() || null:null,write?version():null);
      const timer=setTimeout(()=>{
        finish();
        if (write) error.set("The machine did not confirm the name change.");
      },10000);
      pending={request,machine:id,write,timer};
    } catch (err) {
      finish();
      if (write) error.set(err instanceof Error?err.message:String(err));
    }
  }
  cleanup(store.watchMachineName((source,msg)=>{
    const job=pending;
    if (!job || job.request!==msg.requestId || source!==origin || job.machine!==target() ||
        (origin==="relay" && job.machine!==msg.sourceMachineId)) return;
    const event=msg.event as {kind?:string;data?:{message?:string}}|undefined;
    if (msg.type==="session.event" && event?.kind==="error") {
      finish();
      if (job.write) {
        error.set(event.data?.message || "The machine refused the name change.");
        send(false);
      }
      return;
    }
    const result=MachineNameResult.safeParse(msg);
    if (!result.success) return;
    finish();
    version.set(result.data.version);
    hostname.set(result.data.hostname);
    // After a refusal refresh the version but retain the user's draft.
    if (job.write || !error()) name.set(result.data.name ?? "");
    saved.set(job.write);
  }));
  let previous:string|undefined;
  effect(()=>{
    const id=target();
    if (previous===id) return;
    previous=id;
    finish();
    version.set("");
    error.set("");
    if (id) untracked(()=>send(false));
  });
  cleanup(finish);
  return <>{version()?<View class="gap-2">
    <Text class="text-xs text-muted-foreground">{t.defaultNameLabel}</Text>
    <View class="flex-row gap-2 items-center">
      <Input testID="default-machine-name" accessibilityLabel={t.defaultNameAria} placeholder={hostname()}
        class="flex-1 max-w-xs rounded-md border border-input h-8 px-2 text-sm text-foreground"
        value={name()} disabled={locked()} onSubmit={()=>send(true)}
        onChange={e=>{name.set(e.value);saved.set(false);error.set("");}}/>
      <Button testID="default-machine-save" class={button} disabled={locked()} accessibilityLabel={t.defaultNameSaveAria}
        onPress={()=>send(true)}><Text class="text-xs text-foreground">{t.defaultNameSave}</Text></Button>
    </View>
    <Text class="text-xs text-muted-foreground">{t.defaultNameHint}</Text>
    {!canEdit()?<Text class="text-xs text-muted-foreground">{t.defaultNameDenied}</Text>:null}
    {error()?<Text role="alert" class="text-xs text-destructive" accessibilityLabel={t.defaultNameErrorAria}>{error()}</Text>:null}
    {saved()?<Text accessibilityLiveRegion="polite" class="text-xs text-muted-foreground">{t.defaultNameSaved}</Text>:null}
  </View>:null}</>;
}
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
