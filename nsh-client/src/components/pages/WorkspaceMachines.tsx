import { signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { workspace } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { project } from "../../../../packages/client/src/i18n/catalogs/en/project";
import { connection } from "../../../../packages/client/src/i18n/catalogs/en/connection";
import { Icon } from "../../ui/icons";
import type { KaxStore } from "../../store";
import { TOOLTIP_CLASS } from "../../ui/tokens";
import { MachineAccessMark } from "../MachineAccess";
import { MachineBadges, MachineStatusDot } from "../MachineRowMarks";
import { smallButton } from "./NewProjectPage";

const t = workspace.machines;
export function WorkspaceMachines(props:{store:KaxStore}) {
  const store = props.store;
  const setup=store.enrollment;
  const busy = signal(false);
  const connected = () => store.relayState()==="connected";
  async function connect() {
    if (busy() || !connected()) return;
    busy.set(true);
    try { await store.refreshRelayMachines(); }
    finally { busy.set(false); }
  }
  return <View class="gap-3">
    <View class="flex-row justify-end gap-2">
      {setup.visible()?<Button testID="machines-add" class={smallButton+" disabled:opacity-50"}
        disabled={setup.blocked()} accessibilityState={{busy:setup.busy()}} onPress={()=>void setup.add(false)}>
        <Text class="text-xs text-foreground">{setup.busy()?t.adding:t.addThis}</Text>
      </Button>:null}
      <Button class={smallButton} disabled={!connected() || busy()} onPress={()=>void connect()}>
        <Text class="text-xs text-foreground">{busy()?"Connecting…":t.connect}</Text>
      </Button>
    </View>
    {setup.visible() && setup.trusted()?<Button testID="machines-consent" role="checkbox"
      accessibilityLabel={project.workspaceDialog.trustedConsentLabel} accessibilityState={{checked:setup.checked()}}
      disabled={setup.offline() || setup.busy()} class="flex-row gap-2 items-start rounded-md border border-border p-2"
      onPress={setup.toggle}>
      <Icon name={setup.checked()?"check":"square"} size={15}/>
      <Text class="flex-1 text-xs text-muted-foreground">{project.workspaceDialog.trustedConsentLabel}</Text>
    </Button>:null}
    {setup.visible() && setup.offline()?<Text class="text-xs text-muted-foreground">{connection.relayOffline.controlTooltip}</Text>:null}
    {setup.visible() && setup.error()?<Text role="alert" class="text-xs text-destructive">{setup.error()}</Text>:null}
    {store.relayError()?<Text class="text-xs text-destructive">{store.relayError()}</Text>:null}
    {!store.remoteMachines().length ? <Text class="text-xs text-muted-foreground">{setup.visible()?t.emptyAddable:t.empty}</Text>:null}
    {store.remoteMachines().map(m=><View class="gap-1.5 border-b border-divider pb-3">
      <View class="flex-row items-center flex-wrap gap-2">
        <MachineStatusDot store={store} machineId={m.machineId} online={m.online}/>
        <View class="flex-1 min-w-16" tooltip={<Tooltip class={TOOLTIP_CLASS}>
          <Text class="text-xs text-popover-foreground">{m.name || m.machineId}</Text></Tooltip>}>
          <Text class="truncate text-sm text-foreground">{m.name || m.machineId}</Text>
        </View>
        <MachineBadges store={store} machineId={m.machineId}/>
        <Button testID={"machine-permissions-"+m.machineId} class="rounded-md px-2 h-7 justify-center hover:bg-accent"
          disabled={!connected()}
          tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{t.permissionsTitle.replace("{{machine}}",m.name || m.machineId)}</Text></Tooltip>}
          onPress={()=>store.openMachineSettings(m.machineId,"permissions","relay")}>
          <Text class="text-xs text-muted-foreground">{t.permissions}</Text>
        </Button>
      </View>
      <View class="px-4 gap-1">
        {connected() ? <MachineAccessMark store={store} machineId={m.machineId} interactive/> : null}
        {store.dialFailures()[m.machineId] ? <Text class="text-xs text-destructive">{store.dialFailures()[m.machineId].reason}</Text>:null}
        <View class="flex-row flex-wrap gap-1">{m.capabilities.map(cap=><View class="rounded bg-accent px-1 py-0.5">
          <Text class="text-[11px] text-muted-foreground">{cap}</Text></View>)}</View>
      </View>
    </View>)}
  </View>;
}
