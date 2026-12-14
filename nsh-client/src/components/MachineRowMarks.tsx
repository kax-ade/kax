import { Text, View } from "nsh";
import { Tooltip } from "nsh/base";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import { connection } from "../../../packages/client/src/i18n/catalogs/en/connection";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import { localBinding } from "../sessionView";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { TOOLTIP_CLASS, formatRelativeTime } from "../ui/tokens";

type Props={store:KaxStore;machineId:string;compact?:boolean};
const id=(props:Props,mark:string)=>(props.compact?"switcher-":"")+mark+"-"+props.machineId;
const labels=session.chatList;
const offline=connection.relayOffline;
const badge="text-[11px] px-1 rounded bg-accent text-muted-foreground";
function Hint(props:{text:string}) {
  return <Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{props.text}</Text></Tooltip>;
}

export function MachineStatusDot(props:Props & {online?:boolean}) {
  const unknown=()=>props.store.outage.cached() || props.online===undefined;
  const denied=()=>props.store.shared.machineAccess(props.machineId)==="none";
  const failure=()=>props.store.dialFailures()[props.machineId]?.reason;
  const label=()=>denied() ? !unknown() && !props.online ? labels.machineNoAccessOffline : labels.machineNoAccess
    : unknown() ? labels.machineLivenessUnknown : failure() || (props.online ? labels.machineOnline : labels.machineOffline);
  return <View testID={id(props,"machine-status")} accessible accessibilityLabel={label()}
    tooltip={<Hint text={label()}/>} class="w-4 h-5 items-center justify-center">
    <View class={"w-1.5 h-1.5 rounded-full "+(denied()?"bg-destructive":unknown()?"border border-muted-foreground":
      failure()?"bg-destructive":props.online?"bg-ok":"bg-muted-foreground")}/>
  </View>;
}

export function MachineBadges(props:Props) {
  const snapshot=()=>{
    const at=props.store.outage.lastRoster();
    return at===null ? offline.noSnapshot :
      offline.cachedMarkTitle.replace("{{when}}",formatRelativeTime(new Date(at).toISOString()));
  };
  return <>
    {props.store.shared.machineAccess(props.machineId)==="none" ?
      <Text class="text-[11px] px-1 rounded bg-destructive/10 text-destructive">{machine.access.noneBadge}</Text> : null}
    {props.store.outage.cached() ?
      <View testID={id(props,"machine-cached")} accessible accessibilityLabel={snapshot()} tooltip={<Hint text={snapshot()}/>}>
        <Text class={badge}>{offline.cachedMark}</Text>
      </View> : null}
    {localBinding(props.store)===props.machineId ?
      <View testID={id(props,"this-machine")} accessible accessibilityLabel={labels.thisMachineBadge}
        tooltip={props.compact?<Hint text={labels.thisMachineBadge}/>:undefined}>
        {props.compact?<Icon name="home" size={13} tone="muted"/>:<Text class={badge}>{labels.thisMachineBadge}</Text>}
      </View> : null}
  </>;
}
