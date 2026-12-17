import { cleanup, computed, Overlay, type ViewRef, createMotion, effect, inputModality, reduceMotion, signal, Text, View } from "nsh";
import { elapsedLabel, formatTurnTimestamp, sessionCatalog } from "../../locale";
import { Button } from "nsh/base";
import { elapsedMs } from "../../../../packages/client/src/components/transcript/elapsed";
import type { TranscriptRound } from "../../transcript";

export function railWheelDelta(y:number,mode:"points"|"lines",control:boolean) {
  return control?0:y*(mode==="lines"?16:1);
}

function roundWhen(round:TranscriptRound,running:boolean,locale:Parameters<typeof sessionCatalog>[0],session:ReturnType<typeof sessionCatalog>) {
  const when=formatTurnTimestamp(round.ts,locale,true);
  const span=running || round.ts===round.endedAt?undefined:elapsedMs(round.ts,round.endedAt);
  if(!when || span===undefined)return when;
  return when+" \u00b7 "+elapsedLabel(span,session);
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
  const locale=()=>props.locale??"system";
  const session=computed(()=>sessionCatalog(locale()));
  const height=signal(0);
  // A native Tooltip cannot be hovered. Share one selectable overlay across
  // dots, keeping Tauri's pointer-only delay and grace when crossing the gap.
  const preview=signal<string|null>(null);
  const anchor=signal<ViewRef|null>(null);
  let hovering:string|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const cancel=()=>clearTimeout(timer);
  const dismiss=()=>{cancel();hovering=undefined;preview.set(null);anchor.set(null);};
  const leave=()=>{cancel();timer=setTimeout(dismiss,80);};
  function enter(id:string,node:ViewRef) {
    cancel();
    hovering=id;
    anchor.set(node);
    if (preview()===id) return;
    preview.set(null);
    timer=setTimeout(()=>preview.set(id),400);
  }
  cleanup(cancel);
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
    dismiss();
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
        dismiss();
        focus.set(null);
        props.onWheel(delta);
      }}>
          <View class="absolute inset-x-0 items-center gap-1.5 py-3"
            style={{top:top(),transform:slide.transform}}>
            {rounds().map((round, idx) => {
              let dot:ViewRef|undefined;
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
                  ref={node=>{
                    dot=node;
                    // A streamed answer can replace the native dot under the same round ID.
                    if (node && hovering===round.id) anchor.set(node);
                  }}
                  onMouseEnter={()=>{if(dot)enter(round.id,dot);}} onMouseLeave={leave}
                  onFocusIn={()=>focus.set(inputModality()==="keyboard"?round.id:null)}
                  onFocusOut={()=>{if(focus()===round.id)focus.set(null);}}>
                <Button
                  testID={`round-dot-${round.index}`}
                  accessibilityLabel={round.prompt?session().round.jumpTo.replace("{{prompt}}",()=>round.prompt!):session().round.jumpToUntitled}
                  class="group w-full h-4 rounded-sm items-center justify-center"
                  onPress={() => {dismiss();onSelectRound(round.index);}}
                >
                  <View testID={`round-mark-${round.index}`} class={dotClass()} />
                </Button>
                </View>
              );
            })}
          </View>
      {(()=>{
        const target=preview();
        if (!target) return null;
        const round=rounds().find(r=>r.id===target);
        if (!round) return null;
        const isLast=round===rounds().at(-1);
        return <Overlay anchor={anchor()} placement="right" margin={6} offset={4}
          onMouseEnter={cancel} onMouseLeave={leave} onCancel={dismiss} onPressOutside={dismiss}
          class="w-80 px-3 py-2 rounded-md bg-popover border border-border shadow-md">
          <View selectable class="gap-1.5">
            {round.ts ? <Text class="text-xs text-muted-foreground">{roundWhen(round,isLast && running(),locale(),session())}</Text> : null}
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
          </View>
        </Overlay>;
      })()}
    </View>
  );
}
