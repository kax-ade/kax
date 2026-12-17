import { computed, effect, reduceMotion, signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { unsettled, type BackgroundTask, type BackgroundTaskStatus } from "../../../../packages/client/src/components/transcript/background-tasks";
import { stalledMinutes } from "../../../../packages/client/src/components/transcript/stallTiming";
import { elapsedLabel,sessionCatalog } from "../../locale";
import { truncateForTooltip } from "../../../../packages/client/src/lib/tooltip";
import type { KaxStore } from "../../store";
import { monoFamily } from "../../fonts";
import { Icon } from "../../ui/icons";
import { TOOLTIP_CLASS } from "../../ui/tokens";

const order:BackgroundTaskStatus[] = ["stuck","failed","running","queued","done","cancelled"];
function duration(task:BackgroundTask,now:number,session:ReturnType<typeof sessionCatalog>) {
  const end = task.endedAt === undefined ? now : Date.parse(task.endedAt);
  const ms = end - Date.parse(task.startedAt);
  if (!Number.isFinite(ms)) return "";
  return elapsedLabel(Math.max(0,ms),session);
}

export function BackgroundTasks(props:{store:KaxStore;tasks:BackgroundTask[]}) {
  const session=()=>sessionCatalog(props.store.settings().locale);
  const t=()=>session().backgroundTasks;
  const expanded = props.store.tasksExpanded;
  const now = signal(Date.now());
  const active = computed(()=>props.tasks.some(task=>unsettled(task.status)));
  effect(()=>{
    if (!active()) return;
    const timer = setInterval(()=>now.set(Date.now()),1000);
    return ()=>clearInterval(timer);
  });
  function quiet(task:BackgroundTask) {
    return task.heardAt ? Math.max(0,now()-Date.parse(task.heardAt)) : NaN;
  }
  const status = (task:BackgroundTask):BackgroundTaskStatus => {
    const minutes = props.store.settings().stallMinutes;
    return minutes>0 && (task.status==="queued" || task.status==="running") && quiet(task)>=minutes*60_000 ? "stuck" : task.status;
  };
  const heading = computed(()=>{
    const counts = new Map<BackgroundTaskStatus,number>();
    for (const task of props.tasks) {
      const key = status(task);
      counts.set(key,(counts.get(key) ?? 0)+1);
    }
    const summary = order.filter(key=>counts.has(key)).map(key=>t().count
      .replace("{{count}}",String(counts.get(key))).replace("{{status}}",t()[key])).join(" · ");
    return t().heading.replace("{{summary}}",summary);
  });
  const pulse = reduceMotion()?"":" animate-pulse";
  const tone = (key:BackgroundTaskStatus)=>key==="done"?"bg-ok":key==="failed"?"bg-destructive":
    key==="cancelled"||key==="stuck"?"bg-warn":"bg-muted-foreground"+(key==="running"?pulse:" opacity-50");
  return <View class="mt-4 px-1 gap-0.5">
    <Button testID="background-tasks" accessibilityLabel={heading()} accessibilityState={{expanded:expanded()}} accessibilityLiveRegion="polite" onPress={()=>expanded.update(old=>!old)}
      class="flex-row gap-1.5 items-center rounded hover:bg-accent">
      <Text class={"text-muted-foreground text-xs"+(active()?pulse:"")}>⧗</Text>
      <Text class="text-muted-foreground text-xs shrink truncate" style={{fontFamily:monoFamily()}}>{heading()}</Text>
      <Icon name={expanded()?"chevronDown":"chevronRight"} size={12}/>
    </Button>
    {expanded()?<View testID="task-rows">{props.tasks.map(task=>
      <View class="flex-row items-center gap-2 py-0.5">
        <View class={"h-1.5 w-1.5 rounded-full "+tone(status(task))}/>
        <Text class={status(task)==="failed"?"text-xs text-destructive":status(task)==="stuck"?"text-xs text-warn":"text-xs text-muted-foreground"}>{t()[status(task)]}</Text>
        <Text class="text-xs text-muted-foreground">{task.kind==="shell"?t().kindShell:t().kindJob}</Text>
        <View class="flex-1" tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{truncateForTooltip(task.error ?? task.label)}</Text></Tooltip>}>
          <Text class="text-xs text-foreground truncate">{task.label+(task.error?" — "+task.error:"")+
            (status(task)==="stuck" && Number.isFinite(quiet(task))?" — "+t().quietFor.replace("{{minutes}}",String(stalledMinutes(quiet(task)))):"")}</Text>
        </View>
        <Text class="text-xs text-muted-foreground" style={{fontFamily:monoFamily()}}>{duration(task,now(),session())}</Text>
      </View>)}</View>:null}
  </View>;
}
