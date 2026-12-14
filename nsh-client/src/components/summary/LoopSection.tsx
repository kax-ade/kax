import { Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { cadenceKey, isTerminal, type LoopRow } from "../../../../packages/client/src/components/transcript/automation";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { ICON_BTN_24, TOOLTIP_CLASS } from "../../ui/tokens";

const t = session.automation;
function period(seconds:number) {
  const parts = cadenceKey(seconds);
  switch (parts.key) {
    case "session.automation.durationHoursOnly": return parts.vars.hours+"h";
    case "session.automation.durationMinutesOnly": return parts.vars.minutes+"m";
    case "session.round.durationHours": return parts.vars.hours+"h "+parts.vars.minutes+"m";
    case "session.round.durationMinutes": return parts.vars.minutes+"m "+parts.vars.seconds+"s";
    case "session.round.durationSeconds": return parts.vars.count+"s";
  }
}

function facts(row:LoopRow) {
  const cadence = row.mode==="interval" ? t.every.replace("{{duration}}",period(row.everySeconds!))
    : row.delaySeconds===undefined ? t.selfPaced : t.selfPacedEvery.replace("{{duration}}",period(row.delaySeconds));
  const count = row.maxFires===undefined ? t.fired_other : t.firedOf.replace("{{max}}",String(row.maxFires));
  return [cadence,count.replace("{{count}}",String(row.fires)),row.setBy && t.setBy.replace("{{who}}",()=>row.setBy!)]
    .filter(Boolean).join(" · ");
}

export function LoopSection(props:{store:KaxStore;row:LoopRow}) {
  const open = ()=>!props.store.settings().summaryFolds.loop;
  const paused = ()=>props.row.status==="paused";
  const hint = (label:string)=><Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label}</Text></Tooltip>;
  return <View class="gap-1.5 pt-2 border-t border-divider">
    <View class="flex-row items-center">
      <Button testID="loop-fold" class="flex-row flex-1 gap-1 items-center" accessibilityState={{expanded:open()}}
        onPress={()=>props.store.toggleSummarySection("loop")}>
        <Text class="text-xs text-muted-foreground font-medium flex-1">Loop</Text>
        <Icon name={open()?"chevronDown":"chevronRight"} size={12} tone="muted"/>
      </Button>
      {props.store.canControlLoop(props.row)?<View class="flex-row">
        <Button testID={paused()?"loop-resume":"loop-pause"} class={ICON_BTN_24}
          accessibilityLabel={paused()?t.resume:t.pause} tooltip={hint(paused()?t.resume:t.pause)}
          onPress={()=>props.store.changeLoop(paused()?"active":"paused",props.row)}>
          {paused()?<Icon name="play" size={12}/>:<Text class="text-foreground text-xs">Ⅱ</Text>}
        </Button>
        <Button testID="loop-stop" class={ICON_BTN_24} accessibilityLabel={t.stop} tooltip={hint(t.stop)}
          onPress={()=>props.store.changeLoop("cleared",props.row)}>
          <Icon name="square" size={12}/>
        </Button>
      </View>:null}
    </View>
    {open()?<View testID="summary-loop" accessibilityLabel={t.loopAria} class="flex-row gap-1.5">
      <Text class={paused()?"text-muted-foreground":"text-foreground"}>{isTerminal(props.row)?"✓":paused()?"Ⅱ":"↻"}</Text>
      <View class="flex-1">
        <Text class="text-muted-foreground text-xs">{facts(props.row)}</Text>
        <Text class="text-foreground text-xs truncate">{"— "+props.row.prompt}</Text>
      </View>
    </View>:null}
  </View>;
}
