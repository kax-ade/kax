import { signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { workspace } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import type { KaxStore } from "../../store";
import { TOOLTIP_CLASS } from "../../ui/tokens";
import { MachineAccessNotice, MachinePermissionIcon } from "../MachineAccess";
import { smallButton } from "./NewProjectPage";

const t = workspace.machines;
export function WorkspaceMachines(props:{store:KaxStore}) {
  const store = props.store;
  const busy = signal(false);
  const connected = () => store.relayState()==="connected";
  async function connect() {
    if (busy() || !connected()) return;
    busy.set(true);
    try { await store.refreshRelayMachines(); }
    finally { busy.set(false); }
  }
  return <View class="gap-3">
    <Button class={smallButton+" self-end"} disabled={!connected() || busy()} onPress={()=>void connect()}>
      <Text class="text-xs text-foreground">{busy()?"Connecting…":t.connect}</Text>
    </Button>
    {store.relayError()?<Text class="text-xs text-destructive">{store.relayError()}</Text>:null}
    {!store.remoteMachines().length ? <Text class="text-xs text-muted-foreground">{t.empty}</Text>:null}
    {store.remoteMachines().map(m=><View class="gap-1.5 border-b border-divider pb-3">
      <View class="flex-row items-center flex-wrap gap-2">
        <View class={"w-2 h-2 rounded-full "+(store.dialFailures()[m.machineId]?"bg-destructive":m.online?"bg-ok":"bg-muted-foreground")}/>
        <View class="flex-1 min-w-16" tooltip={<Tooltip class={TOOLTIP_CLASS}>
          <Text class="text-xs text-popover-foreground">{m.name || m.machineId}</Text></Tooltip>}>
          <Text class="truncate text-sm text-foreground">{m.name || m.machineId}</Text>
        </View>
        {m.machineId===store.daemonInfo()?.machineId ? <Text class="text-xs text-muted-foreground">This machine</Text>:null}
        <Button testID={"machine-permissions-"+m.machineId} class="rounded-md px-2 h-7 justify-center hover:bg-accent"
          disabled={!connected()}
          tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{t.permissionsTitle.replace("{{machine}}",m.name || m.machineId)}</Text></Tooltip>}
          onPress={()=>store.openMachineSettings(m.machineId,"permissions","relay")}>
          <Text class="text-xs text-muted-foreground">{t.permissions}</Text>
        </Button>
      </View>
      <View class="px-4 gap-1">
        {store.shared.permissions()?.[m.machineId]==="write" ? <MachinePermissionIcon store={store} machineId={m.machineId}/> :
          <MachineAccessNotice store={store} machineId={m.machineId}/>}
        {store.dialFailures()[m.machineId] ? <Text class="text-xs text-destructive">{store.dialFailures()[m.machineId].reason}</Text>:null}
        <View class="flex-row flex-wrap gap-1">{m.capabilities.map(cap=><View class="rounded bg-accent px-1 py-0.5">
          <Text class="text-[11px] text-muted-foreground">{cap}</Text></View>)}</View>
      </View>
    </View>)}
  </View>;
}
