import { Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { TOOLTIP_CLASS } from "../ui/tokens";

const marks = {
  write: {icon:"keyboard",label:"You can run and type here"},
  read: {icon:"eye",label:"You can watch here, but not type"},
  none: {icon:"ban",label:"You have no access to this machine"},
} as const;

type Props = {store:KaxStore; machineId:string};

export function MachinePermissionIcon(props:Props) {
  const access = () => props.store.shared.permissions()?.[props.machineId];
  const mark = () => access() && marks[access()!];
  return mark() ? <View accessibilityLabel={mark()!.label}
    tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{mark()!.label}</Text></Tooltip>}>
    <Icon name={mark()!.icon} size={14} tone={access()==="none"?"destructive":"muted"}/>
  </View> : null;
}

export function MachineAccessNotice(props:Props) {
  const shared = props.store.shared;
  const access = () => shared.permissions()?.[props.machineId];
  return shared.permissions() && access() !== "write" ? <View class="flex-row gap-2 items-center">
    <MachinePermissionIcon store={props.store} machineId={props.machineId}/>
    <Text class="text-xs text-muted-foreground flex-1">{access() ? marks[access()!].label : shared.accessError() || "Could not check machine access."}</Text>
    {!access() ? <Button class="h-7 px-2 justify-center rounded-md hover:bg-accent" onPress={() => void shared.loadAccess()}>
      <Text class="text-xs text-foreground">Retry</Text>
    </Button> : null}
  </View> : null;
}
