import { computed, createMotion, effect, inputModality, reduceMotion, signal, Text, View } from "nsh";
import { sessionCatalog } from "../../locale";
import { Button, Tooltip } from "nsh/base";
import { formatTurnTimestamp } from "../../ui/tokens";
import { elapsedMs, elapsedParts } from "../../../../packages/client/src/components/transcript/elapsed";
import type { TranscriptRound } from "../../transcript";

export function railWheelDelta(y:number,mode:"points"|"lines",control:boolean) {
  return control?0:y*(mode==="lines"?16:1);
}

function roundWhen(round:TranscriptRound,running:boolean,session:ReturnType<typeof sessionCatalog>) {
  const when=formatTurnTimestamp(round.ts);
  const span=running || round.ts===round.endedAt?undefined:elapsedMs(round.ts,round.endedAt);
  if(!when || span===undefined)return when;
  const p=elapsedParts(span);
  const format=p.unit==="hours"?session.round.durationHours:
    p.unit==="minutes"?session.round.durationMinutes:session.round.durationSeconds;
  const duration=format.replace("{{count}}",String(p.seconds)).replace("{{seconds}}",String(p.seconds))
    .replace("{{minutes}}",String(p.minutes)).replace("{{hours}}",String(p.hours));
  return when+" · "+duration;
}

/**
 * 28px (`w-7`) vertical dot rail down the left edge of the transcript pane
 * mirroring `packages/client/src/components/transcript/RoundNav.tsx`.
 * One clickable dot per user round; active dot is enlarged, error rounds tint `destructive`.
 */
export function RoundNav(props: {
  locale?:Parameters<typeof sessionCatalog>[0];
  rounds: () => TranscriptRound[];
  visibleRounds: () => ReadonlySet<number>;
  running: () => boolean;
  chat:string|null;
  onSelectRound: (index: number) => void;
  onWheel: (delta:number) => void;
}) {
  const { rounds, visibleRounds, running, onSelectRound } = props;
  const session=()=>sessionCatalog(props.locale??'en');
  const height=signal(0);
  const focus=signal<string|null>(null);
  const top=computed(()=>{
    // Each 16px button has a 6px gap to the next, with 12px at both ends.
    const count=rounds().length;
    const overflow=count*22+18-height();
    if(overflow<=0)return -overflow/2;
    const key=focus();
    const focused=key===null?-1:rounds().findIndex(r=>r.id===key);
    const index=focused>=0?focused:Math.max(-1,...visibleRounds());
    return index<0?-overflow:-Math.min(overflow,Math.max(0,20+index*22-height()/2));
  });
  const slide=createMotion();
  let previous:number|undefined;
  const ready=computed(()=>height()>0 && rounds().length>0);
  effect(()=>{
    void props.chat; // Reset focus and motion when the conversation changes.
    previous=undefined;
    focus.set(null);
    slide.reset();
  });
  effect(()=>{
    if(!ready()){previous=undefined;return;}
    const next=top();
    const from=previous;
    previous=next;
    if(from!==undefined && from!==next && !reduceMotion())
      void slide.play({keyframes:{translateY:[from-next,0]},duration:200,easing:"easeOut"});
    return ()=>slide.reset();
  });

  return (
    <View testID="round-nav-rail" class="w-7 shrink-0 overflow-hidden"
      accessibilityLabel={session().round.navAria}
      onLayout={e=>height.set(e.bounds.size.height)}
      onWheel={e=>{
        const delta=railWheelDelta(e.delta.y,e.deltaMode,e.modifiers.control);
        if(!delta)return;
        focus.set(null);
        props.onWheel(delta);
      }}>
          <View class="absolute inset-x-0 items-center gap-1.5 py-3"
            style={{top:top(),transform:slide.transform}}>
            {rounds().map((round, idx) => {
              const isLast = idx === rounds().length - 1;
              const active = () => visibleRounds().has(round.index);
              const dotClass = () => {
                const fill = isLast && running() ? (reduceMotion() ? "bg-muted-foreground" : "bg-muted-foreground animate-pulse")
                  : round.hasError ? "bg-destructive" : active() ? "bg-foreground/70" : "bg-muted-foreground/40";
                const hover = round.hasError ? "group-hover:bg-destructive/70 group-focus-visible:bg-destructive/70"
                  : "group-hover:bg-foreground group-focus-visible:bg-foreground";
                return `${active() ? "w-2 h-2" : "w-1.5 h-1.5"} rounded-full ${fill} ${hover}`;
              };

              return (
                <View class="w-full h-4 shrink-0"
                  onFocusIn={()=>focus.set(inputModality()==="keyboard"?round.id:null)}
                  onFocusOut={()=>{if(focus()===round.id)focus.set(null);}}>
                <Button
                  testID={`round-dot-${round.index}`}
                  accessibilityLabel={round.prompt?session().round.jumpTo.replace("{{prompt}}",()=>round.prompt!):session().round.jumpToUntitled}
                  tooltip={<Tooltip placement="right" class="w-80 px-3 py-2 gap-1.5 rounded-md bg-popover border border-border shadow-md">
                    {round.ts ? <Text class="text-xs text-muted-foreground">{roundWhen(round,isLast && running(),session())}</Text> : null}
                    <View>
                      <Text class="text-[11px] text-muted-foreground font-medium">{session().round.summaryQuestion}</Text>
                      <Text class="text-popover-foreground text-xs leading-4 max-h-12 overflow-hidden">{round.prompt || session().round.summaryUntitled}</Text>
                    </View>
                    <View>
                      <Text class="text-[11px] text-muted-foreground font-medium">{session().round.summaryAnswer}</Text>
                      {round.answer ? (
                        <Text class="text-popover-foreground text-xs leading-4 max-h-20 overflow-hidden">{round.answer}</Text>
                      ) : <Text class="text-muted-foreground text-xs italic">{isLast && running() ? session().round.summaryRunning : session().round.summaryNoAnswer}</Text>}
                    </View>
                  </Tooltip>}
                  class="group w-full h-4 rounded-sm items-center justify-center"
                  onPress={() => onSelectRound(round.index)}
                >
                  <View testID={`round-mark-${round.index}`} class={dotClass()} />
                </Button>
                </View>
              );
            })}
          </View>
    </View>
  );
}
