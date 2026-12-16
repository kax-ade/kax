import { computed, effect, reduceMotion, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxStore } from "../../store";
import { sessionCatalog } from "../../locale";
import { CONTINUE_WAIT_MS, stalledMinutes } from "../../../../packages/client/src/components/transcript/stallTiming";
import type { SessionActivity } from "../../../../packages/client/src/components/transcript/activity";
import { summaryCatalog } from "../summary/panel";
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

  const locale=()=>props.store.settings().locale;
  const labels=()=>sessionCatalog(locale()).agent;
  function stepLabel(status:string,content:string,current:boolean) {
    const t=labels();
    const state=status==="completed"?t.planTaskDone:status==="in_progress"?t.planTaskRunning:
      status==="pending"?t.planTaskPending:t.planTaskUnknown;
    return state+" "+content+(current?" "+summaryCatalog(locale()).plan.current:"");
  }
  const doneCount = () => steps().filter((s) => s.status === "completed").length;
  const heading=()=>labels().boardPlan.replace("{{done}}",String(doneCount())).replace("{{total}}",String(steps().length));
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
                  testID="running-plan-toggle" accessibilityLiveRegion="polite"
                  accessibilityLabel={heading()+(!expanded() && currentStep()?" "+currentStep()!.content:"")}
                  accessibilityState={{expanded:expanded()}}
                  class="w-full py-1 px-1.5 rounded-md hover:bg-row-hover flex-row items-center gap-1.5"
                  onPress={() => expanded.update((v) => !v)}
                >
                  <Icon name="listTodo" size={13} tone="muted" />
                  <Text class="text-muted-foreground text-xs font-medium">
                    {heading()}
                  </Text>
                  {!expanded() && currentStep() ? (
                    <><Text accessible={false} class="shrink-0 text-muted-foreground text-xs opacity-60">{"\u00b7"}</Text>
                    <Text testID="running-plan-current" class="text-foreground text-xs truncate flex-1">
                      {currentStep()?.content}
                    </Text></>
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
                      return (
                        <View accessible testID={"plan-step-"+idx}
                          accessibilityLabel={stepLabel(step.status,step.content,isCurrent)}
                          class={
                            isCurrent
                              ? "px-1.5 py-0.5 rounded-sm bg-accent flex-row items-start gap-2"
                              : "px-1.5 py-0.5 rounded-sm flex-row items-start gap-2"
                          }
                        >
                          <View class={"mt-0.5 shrink-0"+(isCurrent && !reduceMotion()?" animate-pulse":"")}>
                            <Icon name={iconName} size={14} tone={isCurrent?"primaryInk":"muted"} />
                          </View>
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

type AgentLabels=ReturnType<typeof sessionCatalog>["agent"];

export function describe(activity: SessionActivity,labels:AgentLabels=sessionCatalog("en").agent) {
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
  const labels=()=>sessionCatalog(store.settings().locale).agent;
  const phrase = () => {
    const a = activity();
    return a.kind === "running" && a.thought ? a.thought : describe(a,labels());
  };
  const elapsed = () => {
    const a = activity();
    return a.kind === "idle" ? "" : elapsedLabel(clock(),a.since);
  };
  type Mark={key:string;progressAt:string;at:number};
  const snooze=store.stallSnooze;
  const stopping=signal<Mark|null>(null);
  const canStop=store.canInterrupt;
  const pty=()=>store.activeSession()?.mode==="pty";
  const threshold=()=>store.settings().stallMinutes*60000;
  const running=()=>{
    const a=activity();
    return a.kind==="running"?a:null;
  };
  const quiet=()=>{
    const a=running();
    const ms=a?clock()-Date.parse(a.progressAt):0;
    return ms>0?ms:0;
  };
  const minutes=()=>String(stalledMinutes(quiet()));
  const recent=(mark:Mark|null,ms:number)=>!!mark && mark.key===store.chatKey() &&
    mark.progressAt===running()?.progressAt && clock()-mark.at<ms;
  const stalled=()=>canStop() && threshold()>0 && quiet()>=threshold() &&
    !(snooze()?.progressAt===running()?.progressAt && clock()-snooze()!.at<threshold());
  const busy=()=>pty()?recent(stopping(),CONTINUE_WAIT_MS):store.queue.continuing(store.chatKey());
  function act(wait:boolean) {
    const a=running();
    if (!a || !stalled() || busy()) return;
    const mark={key:store.chatKey(),progressAt:a.progressAt,at:Date.now()};
    if (wait) snooze.set(mark);
    else if (store.recoverStall(mark.key,mark.progressAt,labels().continuePrompt.replace("{{minutes}}",minutes())) && pty()) stopping.set(mark);
  }
  function notice() {
    const a=running();
    if (!a) return "";
    const t=labels();
    const line=a.verb==="working" ? a.after!==undefined?t.stalledAfter:t.stalledIdle : t.stalled;
    return line.replace("{{minutes}}",minutes()).replace("{{tool}}",()=>a.after??"")
      .replace("{{step}}",()=>describe(a,t));
  }
  return <>
    <View testID="activity-line" class="mt-4 flex-row items-center gap-2">
      {running()?<Text class={"text-muted-foreground text-xs"+(reduceMotion()?"":" animate-pulse")}>{"\u273b"}</Text>:null}
      <Text class="text-muted-foreground text-xs truncate shrink" accessibilityLiveRegion="polite"
        accessibilityLabel={describe(activity(),labels())}>{phrase()}</Text>
      {canStop()?<>
        <Button testID="activity-interrupt" class="group py-1 -my-1 rounded"
          accessibilityLabel={labels().stopAria.replace("{{hint}}",labels().stopHint)}
          onPress={()=>store.interruptActiveSession()}>
          <Text class="text-muted-foreground text-xs group-hover:underline group-focus-visible:underline group-hover:text-foreground">{labels().stopHint}</Text>
        </Button>
        <Text class="text-xs text-muted-foreground opacity-60">{"\u00b7"}</Text>
      </>:null}
      {quiet()>=60000?<>
        <Text class="text-xs text-warn">{labels().noProgress.replace("{{minutes}}",minutes())}</Text>
        <Text class="text-xs text-muted-foreground opacity-60">{"\u00b7"}</Text>
      </>:null}
      <Text class="text-muted-foreground text-xs">{elapsed()}</Text>
    </View>
    {stalled()?<View testID="activity-stalled" class="mt-2 w-full flex-row flex-wrap items-center gap-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2">
      <Text class="text-xs text-foreground flex-1 basis-64" accessibilityLiveRegion="polite">
        {notice()+" "}<Text class="text-muted-foreground">{pty()?labels().stalledHintPty:labels().stalledHint}</Text>
      </Text>
      <View class="flex-row flex-wrap gap-2">
        <Button testID="stall-continue" disabled={busy()} class="rounded bg-primary px-2.5 py-1 hover:bg-primary/90 disabled:opacity-60" onPress={()=>act(false)}>
          <Text class="text-xs font-medium text-primary-foreground">{busy()?labels().interrupting:pty()?labels().interruptOnly:labels().interruptAndContinue}</Text>
        </Button>
        <Button testID="stall-wait" disabled={busy()} class="rounded px-2.5 py-1 hover:bg-accent disabled:opacity-60" onPress={()=>act(true)}>
          <Text class="text-xs text-muted-foreground">{labels().keepWaiting}</Text>
        </Button>
      </View>
    </View>:null}
  </>;
}
