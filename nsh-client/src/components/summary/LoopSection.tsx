import { Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { cadenceKey, isTerminal, type LoopRow } from "../../../../packages/client/src/components/transcript/automation";
import { sessionCatalog } from "../../locale";
import { summaryCatalog } from "./panel";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { ICON_BTN_24, TOOLTIP_CLASS } from "../../ui/tokens";


function period(seconds:number,locale:ReturnType<typeof sessionCatalog>) {
  const parts = cadenceKey(seconds);
  switch (parts.key) {
    case "session.automation.durationHoursOnly": return locale.automation.durationHoursOnly.replace("{{hours}}",String(parts.vars.hours));
    case "session.automation.durationMinutesOnly": return locale.automation.durationMinutesOnly.replace("{{minutes}}",String(parts.vars.minutes));
    case "session.round.durationHours": return locale.round.durationHours.replace("{{hours}}",String(parts.vars.hours)).replace("{{minutes}}",String(parts.vars.minutes));
    case "session.round.durationMinutes": return locale.round.durationMinutes.replace("{{minutes}}",String(parts.vars.minutes)).replace("{{seconds}}",String(parts.vars.seconds));
    case "session.round.durationSeconds": return locale.round.durationSeconds.replace("{{count}}",String(parts.vars.count));
  }
}

function facts(row:LoopRow,locale:ReturnType<typeof sessionCatalog>) {
  const t=locale.automation;
  const cadence = row.mode==="interval" ? t.every.replace("{{duration}}",period(row.everySeconds!,locale))
    : row.delaySeconds===undefined ? t.selfPaced : t.selfPacedEvery.replace("{{duration}}",period(row.delaySeconds,locale));
  const count = row.maxFires===undefined ? (row.fires===1?t.fired_one:t.fired_other) : t.firedOf.replace("{{max}}",String(row.maxFires));
  return [cadence,count.replace("{{count}}",String(row.fires)),row.setBy && t.setBy.replace("{{who}}",()=>row.setBy!)]
    .filter(Boolean).join(" · ");
}

export function LoopSection(props:{store:KaxStore;row:LoopRow}) {
  const t=()=>sessionCatalog(props.store.settings().locale).automation;
  const open = ()=>!props.store.settings().summaryFolds.loop;
  const paused = ()=>props.row.status==="paused";
  const hint = (label:string)=><Tooltip placement="left" class={TOOLTIP_CLASS+" max-w-[280px]"}><Text class="text-xs text-popover-foreground">{label}</Text></Tooltip>;
  return <View class="gap-1.5 pt-2 border-t border-divider">
    <View class="flex-row items-center">
      <Button testID="loop-fold" class="flex-row flex-1 gap-1 items-center" accessibilityState={{expanded:open()}}
        onPress={()=>props.store.toggleSummarySection("loop")}>
        <Text class="text-xs text-muted-foreground font-medium flex-1">{summaryCatalog(props.store.settings().locale).loop.title}</Text>
        <Icon name={open()?"chevronDown":"chevronRight"} size={12} tone="muted"/>
      </Button>
      {props.store.canControlLoop(props.row)?<View class="flex-row">
        <Button testID={paused()?"loop-resume":"loop-pause"} class={ICON_BTN_24}
          accessibilityLabel={paused()?t().resume:t().pause} tooltip={hint(paused()?t().resume:t().pause)}
          onPress={()=>props.store.changeLoop(paused()?"active":"paused",props.row)}>
          {paused()?<Icon name="play" size={12}/>:<Text class="text-foreground text-xs">Ⅱ</Text>}
        </Button>
        <Button testID="loop-stop" class={ICON_BTN_24} accessibilityLabel={t().stop} tooltip={hint(t().stop)}
          onPress={()=>props.store.changeLoop("cleared",props.row)}>
          <Icon name="square" size={12}/>
        </Button>
      </View>:null}
    </View>
    {open()?<View testID="summary-loop" accessibilityLabel={t().loopAria} class="flex-row gap-1.5">
      <Text class={paused()?"text-muted-foreground":"text-foreground"}>{isTerminal(props.row)?"✓":paused()?"Ⅱ":"↻"}</Text>
      <View class="flex-1">
        <Text class="text-muted-foreground text-xs">{facts(props.row,sessionCatalog(props.store.settings().locale))}</Text>
        <Text class="text-foreground text-xs truncate">{"— "+props.row.prompt}</Text>
      </View>
    </View>:null}
  </View>;
}
