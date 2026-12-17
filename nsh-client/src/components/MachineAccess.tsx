import { signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { machineCatalog } from "../locale";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { ICON_BTN_24, TOOLTIP_CLASS } from "../ui/tokens";

const icons = {write:"keyboard",read:"eye",none:"ban"} as const;

type Props = {store:KaxStore; machineId:string};

export function MachineAccessMark(props:Props & {interactive?:boolean}) {
  const store=props.store;
  const shared=()=>store.shared.sharing().get(props.machineId);
  const t=()=>machineCatalog(store.settings().locale).sharing;
  const busy=signal(false);
  const failed=signal<Map<string,boolean>|null>(null);
  const label=()=>shared()?t().stateShared:t().statePrivate;
  const disabled=()=>busy() || store.shared.checkingAccess() || store.relayState()!=="connected" ||
    !store.relayAccountId() || !store.relayUrl() || store.sharingLocked();
  async function flip() {
    if (disabled()) return;
    busy.set(true);
    failed.set(null);
    try { if (await store.toggleMachineSharing(props.machineId)===false) failed.set(store.shared.sharing()); }
    finally { busy.set(false); }
  }
  return <>
    {shared()===undefined ? props.interactive && store.shared.machineAccess(props.machineId)!=="write" ?
      <MachineAccessNotice store={store} machineId={props.machineId}/> :
      <MachinePermissionIcon store={store} machineId={props.machineId}/> :
      props.interactive ? <Button testID={"machine-share-"+props.machineId} class={ICON_BTN_24}
        disabled={disabled()} selected={!!shared()} accessibilityLabel={shared()?t().stopAria:t().startAria}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{store.sharingLocked()?label():shared()?t().stopTitle:t().startTitle}</Text></Tooltip>}
        onPress={()=>void flip()}>
        <Icon name={shared()?"users":"lock"} size={12} tone="muted"/>
      </Button> : <View accessible accessibilityLabel={label()}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label()}</Text></Tooltip>}>
        <Icon name={shared()?"users":"lock"} size={12} tone="muted"/>
      </View>}
    {failed()===store.shared.sharing()?<Text role="alert" class="text-xs text-destructive">{t().changeFailed}</Text>:null}
  </>;
}

export function MachinePermissionIcon(props:Props) {
  const mark = () => {
    const access=props.store.shared.machineAccess(props.machineId);
    if (access==="write" || access==="read" || access==="none") {
      return {label:machineCatalog(props.store.settings().locale).access[access],icon:icons[access]};
    }
  };
  return <>{mark() ? <View accessible accessibilityLabel={mark()!.label}
    tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{mark()!.label}</Text></Tooltip>}>
    <Icon name={mark()!.icon} size={14} tone={mark()!.icon==="ban"?"destructive":"muted"}/>
  </View> : null}</>;
}

export function MachineAccessNotice(props:Props & {settings?:boolean}) {
  const shared=props.store.shared;
  const machine=()=>machineCatalog(props.store.settings().locale);
  const t=()=>machine().settings;
  const access=()=>shared.machineAccess(props.machineId);
  const reason=()=>{
    switch (access()) {
      case "read": return props.settings ? t().readOnly : machine().access.read;
      case "none": return props.settings ? t().noAccess : machine().access.none;
      case "checking": return t().accessChecking;
      case "unknown": return t().accessUnknown;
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
      <Text class="text-xs text-foreground">{t().accessRetry}</Text>
    </Button> : null}
  </View> : null}</>;
}
