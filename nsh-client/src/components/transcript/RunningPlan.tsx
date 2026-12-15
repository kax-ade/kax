import { computed, effect, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxStore } from "../../store";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { SessionActivity } from "../../../../packages/client/src/components/transcript/activity";
import { Icon } from "../../ui/icons";

/**
 * Live collapsible inline plan checklist at the foot of the transcript,
 * mirroring `packages/client/src/components/transcript/RunningPlan.tsx` (#2097)
 * plus `ActivityLine.tsx`.
 */
export function RunningPlan(props: {store:KaxStore}) {
  const display = props.store.activeTranscriptDisplay;
  const steps = () => display().plan ?? [];
  const activity = () => display().activity;
  const expanded = signal(true);

  const doneCount = () => steps().filter((s) => s.status === "completed").length;
  const currentIdx = () => steps().findIndex((s) => s.status === "in_progress");
  const currentStep = () => {
    const idx = currentIdx();
    return idx >= 0 ? steps()[idx] : undefined;
  };

  return (
    <View class="w-full">
      {steps().length > 0 || activity().kind !== "idle" ? (
        <View class="py-2 w-full items-center">
          <View class="w-full max-w-[800px] gap-1.5">
            {steps().length > 0 ? (
              <View testID="running-plan" class="gap-1">
                <Button
                  testID="running-plan-toggle"
                  class="w-full py-1 px-1.5 rounded-md hover:bg-row-hover flex-row items-center gap-1.5"
                  onPress={() => expanded.update((v) => !v)}
                >
                  <Icon name="listTodo" size={13} tone="muted" />
                  <Text class="text-muted-foreground text-xs font-medium">
                    {session.agent.boardPlan.replace("{{done}}",String(doneCount())).replace("{{total}}",String(steps().length))}
                  </Text>
                  {!expanded() && currentStep() ? (
                    <Text testID="running-plan-current" class="text-foreground text-xs truncate flex-1">
                      {currentStep()?.content}
                    </Text>
                  ) : null}
                  <Icon name={expanded() ? "chevronDown" : "chevronRight"} size={12} tone="muted" />
                </Button>

                {expanded() ? (
                  <View class="ml-2 pl-2.5 border-l border-border/60 gap-0.5">
                    {steps().map((step, idx) => {
                      const isCurrent = idx === currentIdx();
                      const iconName =
                        step.status === "completed"
                          ? "circleCheck"
                          : isCurrent || step.status === "in_progress"
                            ? "circleDot"
                            : "circle";
                      const iconTone =
                        step.status === "completed"
                          ? "ok"
                          : isCurrent
                            ? "primaryInk"
                            : "muted";
                      return (
                        <View
                          class={
                            isCurrent
                              ? "px-1.5 py-0.5 rounded-sm bg-accent flex-row items-center gap-2"
                              : "px-1.5 py-0.5 rounded-sm flex-row items-center gap-2"
                          }
                        >
                          <Icon name={iconName} size={12} tone={iconTone} />
                          <Text
                            class={
                              step.status === "completed"
                                ? "text-muted-foreground text-xs line-through flex-1"
                                : isCurrent
                                  ? "text-foreground text-xs font-medium flex-1"
                                  : "text-foreground/90 text-xs flex-1"
                            }
                          >
                            {step.content}
                          </Text>
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            ) : null}

            {activity().kind !== "idle" ? <ActivityLine store={props.store}/> : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const labels = session.agent;

export function describe(activity: SessionActivity) {
  if (activity.kind !== "running") return activity.kind === "idle" ? "" : labels.waiting;
  const {verb,target} = activity;
  if (target !== undefined) return labels[verb].replace("{{target}}",()=>target);
  if (verb === "planning" || verb === "thinking" || verb === "working") return labels[verb];
  return labels[`${verb}Bare` as const];
}

export function elapsedLabel(now:number, since:string) {
  const start = Date.parse(since);
  if (!Number.isFinite(start)) return "";
  const seconds = Math.max(0,Math.floor((now-start)/1000));
  return seconds < 60 ? seconds+"s" : Math.floor(seconds/60)+":"+String(seconds%60).padStart(2,"0");
}

function ActivityLine(props:{store:KaxStore}) {
  const store = props.store;
  const activity = () => store.activeTranscriptDisplay().activity;
  const active = computed(()=>activity().kind !== "idle");
  const clock = signal(Date.now());
  effect(()=>{
    if (!active()) return;
    clock.set(Date.now());
    const timer = setInterval(()=>clock.set(Date.now()),1000);
    return ()=>clearInterval(timer);
  });
  const phrase = () => {
    const a = activity();
    return a.kind === "running" && a.thought ? a.thought : describe(a);
  };
  const elapsed = () => {
    const a = activity();
    return a.kind === "idle" ? "" : elapsedLabel(clock(),a.since);
  };
  const quiet = () => {
    const a = activity();
    if (a.kind !== "running") return 0;
    const minutes = Math.floor((clock()-Date.parse(a.progressAt))/60000);
    return minutes > 0 ? minutes : 0;
  };
  return <View testID="activity-line" class="mt-4 flex-row items-center gap-2">
    <View class="w-1.5 h-1.5 rounded-full bg-ok"/>
    <Text class="text-muted-foreground text-xs truncate shrink" accessibilityLabel={describe(activity())}>{phrase()}</Text>
    {!store.decisionBlock() ? <Button testID="activity-interrupt" onPress={()=>store.interruptActiveSession()}>
      <Text class="text-muted-foreground text-xs">{labels.stopHint}</Text>
    </Button> : null}
    {quiet() ? <Text class="text-xs text-warn">{labels.noProgress.replace("{{minutes}}",String(quiet()))}</Text> : null}
    <Text class="text-muted-foreground text-xs">{elapsed()}</Text>
  </View>;
}
