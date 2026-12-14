import { Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { TOOLTIP_CLASS } from "../ui/tokens";

const icons = {write:"keyboard",read:"eye",none:"ban"} as const;
const t=machine.settings;

type Props = {store:KaxStore; machineId:string};

export function MachinePermissionIcon(props:Props) {
  const mark = () => {
    const access=props.store.shared.machineAccess(props.machineId);
    if (access==="write" || access==="read" || access==="none") {
      return {label:machine.access[access],icon:icons[access]};
    }
  };
  return <>{mark() ? <View accessible accessibilityLabel={mark()!.label}
    tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{mark()!.label}</Text></Tooltip>}>
    <Icon name={mark()!.icon} size={14} tone={mark()!.icon==="ban"?"destructive":"muted"}/>
  </View> : null}</>;
}

export function MachineAccessNotice(props:Props & {settings?:boolean}) {
  const shared=props.store.shared;
  const access=()=>shared.machineAccess(props.machineId);
  const reason=()=>{
    switch (access()) {
      case "read": return props.settings ? t.readOnly : machine.access.read;
      case "none": return props.settings ? t.noAccess : machine.access.none;
      case "checking": return t.accessChecking;
      case "unknown": return t.accessUnknown;
      default: return "";
    }
  };
  function retry() {
    if (!shared.checkingAccess() && access()==="unknown") void shared.loadAccess();
  }
  return <>{reason() ? <View class="flex-row gap-2 items-center">
    {!props.settings ? <MachinePermissionIcon store={props.store} machineId={props.machineId}/> : null}
    <Text accessibilityLiveRegion="polite" class="text-xs text-muted-foreground flex-1">{reason()}</Text>
    {access()==="unknown" ? <Button testID={"retry-access-"+props.machineId}
      class="h-7 px-2 justify-center rounded-md border border-input hover:bg-accent disabled:opacity-40"
      disabled={shared.checkingAccess()} onPress={retry}>
      <Text class="text-xs text-foreground">{t.accessRetry}</Text>
    </Button> : null}
  </View> : null}</>;
}
