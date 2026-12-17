import { effect, signal, Text, View } from "nsh";
import { Button, Dialog, Tooltip } from "nsh/base";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { TOOLTIP_CLASS } from "../../ui/tokens";

const labels = session.sessionPanel;
const action = "h-9 w-9 rounded-md items-center justify-center hover:bg-accent disabled:opacity-50";

export function OccupiedNotice(props: {store: KaxStore}) {
  const {store} = props;
  const control = store.takeover;
  const question = signal<{target:string; kill:boolean} | null>(null);
  effect(() => {
    const q = question();
    if (q && (q.target !== control.target() || q.kill !== control.canForce() || control.pending())) question.set(null);
  });
  const who = () => {
    const writer = store.activeSession()?.occupant;
    if (writer?.kind !== "process" || !writer.pid) return "";
    return (writer.processName ? labels.occupantNamed : labels.occupantPid)
      .replace("{{pid}}",String(writer.pid)).replace("{{name}}",() => writer.processName ?? "");
  };
  const describe = () => {
    if (!who()) return labels.occupiedUnnamed;
    const cwd = store.activeSession()?.occupant?.cwd;
    return (cwd ? labels.takeOverDialogProcessInCwd : labels.takeOverDialogProcess)
      .replace(/<\/?who>/g,"").replace("{{cwd}}",() => cwd ?? "").replace("{{who}}",who);
  };
  const label = () => control.canForce() ? labels.forceStopCta : labels.takeOverCta;
  const confirm = () => {
    const q = question();
    question.set(null);
    if (q) control.confirm(q.target,q.kill);
  };
  return <View testID="occupied-notice" class="min-h-[80px] flex-row items-center gap-3 px-4 py-3">
    <Icon name="lock" size={16} tone="muted"/>
    <View class="min-w-0 flex-1 gap-1">
      <Text class="text-xs font-semibold text-foreground">{who() ? labels.occupiedLine : labels.occupiedLineUnnamed}</Text>
      <Text class="text-xs text-muted-foreground">{labels.occupiedContinue}</Text>
      {!control.target() ? <Text class="text-xs text-muted-foreground">{labels.observerNoTakeover}</Text> :
        control.pending() ? <Text class="text-xs text-muted-foreground">
          {control.stoppingForcibly() ? labels.forceStopping : who() ? labels.stoppingProcess : labels.takingOver}
        </Text> : control.canForce() ? <Text class="text-xs text-muted-foreground">{labels.forceStopLine.replace("{{who}}",who)}</Text> : null}
    </View>
    {control.target() ? <View class="flex-row items-center gap-1">
      <Button testID="occupied-retry" class={action} disabled={control.pending()} accessibilityLabel={labels.occupiedRetry}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{labels.occupiedRetry}</Text></Tooltip>}
        onPress={control.retry}>
        <Icon name="refresh" size={16}/>
      </Button>
      <Button testID="occupied-takeover" class={action} disabled={control.pending()} accessibilityLabel={label()}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label()}</Text></Tooltip>}
        onPress={() => question.set({target:control.target()!, kill:control.canForce()})}>
        <Icon name={control.canForce() ? "stop" : "takeover"} size={16}/>
      </Button>
      {store.branch.available() ? <Button testID="occupied-fork" class={action} disabled={control.pending()}
        accessibilityLabel={labels.occupiedFork} onPress={()=>store.branch.open()}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{labels.occupiedFork}</Text></Tooltip>}>
        <Icon name="fork" size={16}/>
      </Button> : null}
    </View> : null}
    {question() && !control.pending() && question()?.target === control.target() && question()?.kill === control.canForce() ?
      <Dialog open accessibilityLabel={control.canForce() ? labels.forceStopDialogTitle : labels.takeOverDialogTitle}
        onOpenChange={e => {if (!e.open) question.set(null);}} backdropClass="bg-black/50"
        class="m-auto w-[480px] max-w-[94%] bg-background rounded-xl border border-border p-5 gap-3">
        <Text class="text-base font-semibold text-foreground">{control.canForce() ? labels.forceStopDialogTitle : labels.takeOverDialogTitle}</Text>
        <Text class="text-sm text-foreground">{describe()}</Text>
        <Text class="text-sm text-muted-foreground">{control.canForce() ? labels.forceStopCaveat.replace("{{who}}",who) :
          who() ? labels.takeOverPidCaveat : labels.takeOverUnnamedCaveat}</Text>
        <View class="flex-row justify-end gap-2">
          <Button testID="takeover-cancel" class="px-3 h-8 justify-center rounded-md hover:bg-accent" onPress={() => question.set(null)}>
            <Text class="text-sm text-foreground">{labels.takeOverCancel}</Text>
          </Button>
          <Button testID="takeover-confirm" class={"px-3 h-8 justify-center rounded-md " + (control.canForce() ? "bg-destructive" : "bg-primary")}
            onPress={confirm}>
            <Text class="text-sm text-primary-foreground">{label()}</Text>
          </Button>
        </View>
      </Dialog> : null}
  </View>;
}
