import { Text, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { fenceRenderer } from "./FenceCopy";
import { textMenu } from "../../ui/Input";
import { elapsedMs } from "../../../../packages/client/src/components/transcript/elapsed";
import { elapsedLabel, sessionCatalog } from "../../locale";
import type { KaxStore } from "../../store";
import type { Preview } from "../../roundIndex";
import { providerLabel, ProviderIcon } from "../../ui/ProviderIcon";
import { formatTurnTimestamp } from "../../ui/tokens";
import { describeToolCall } from "./ToolRun";
import { TranscriptLog } from "./TranscriptLog";
import { SentInput } from "./PromptBubble";

// Reuse formatting and copy controls, without live command actions, media
// downloads or file probes for text from a historical snapshot.
function HistoryAnswer(props:{store:KaxStore;scope:string;text:string}) {
  return <TextView {...textMenu(()=>TextView.plainText(TextView.parse(props.text)))}
    markdown={props.text} selectable renderCodeBlock={fenceRenderer(props.store,props.scope)}
    renderImage={image=><Text class="text-xs text-muted-foreground">{image.alt || image.src}</Text>}/>;
}

// File offsets and tool ids in earlier turns do not identify live actions.
// Keep disclosure local and text selectable without live approval or run controls.
export function HistoryRound(props:{store:KaxStore;preview:Preview;part:"prompt"|"header"|"answer";onPinnedToggle?:()=>void}) {
  const session=()=>sessionCatalog(props.store.settings().locale);
  const history=props.store.roundHistory;
  const preview=props.preview;
  const row=preview.row;
  const open=preview.open;
  const duration=row.durationMs??(row.complete?elapsedMs(row.startedAt,row.endedAt):undefined);
  const label=()=>[providerLabel(props.store.activeSession()?.vendor??"")||"Assistant",
    duration===undefined?undefined:session().round.ranFor.replace("{{duration}}",elapsedLabel(duration,session())),
    row.outcome==="failed"?session().round.outcomeFailed:row.outcome==="cancelled"?session().round.outcomeCancelled:undefined,
  ].filter(Boolean).join(" · ");
  const details=()=>history.details().get(preview);
  const prompt=()=>open()?details()?.items?.find(item=>item.kind==="entry" && item.entry.kind==="user"):undefined;
  const promptEntry=()=>{
    const entry=prompt();
    return entry?.kind==="entry"?entry:undefined;
  };
  const question=()=>(promptEntry()?.entry.text??preview.prompt)||session().round.summaryUntitled;
  function toggle(){
    props.onPinnedToggle?.();
    open.set(!open());
    if(open())void history.expand(preview);
  }
  if (props.part==="prompt") return <View class="gap-2 pt-2">
    <Text class="text-center text-muted-foreground text-[11px]">{formatTurnTimestamp(row.startedAt)}</Text>
    <View selectable class="self-end max-w-[85%] bg-muted rounded-xl px-3 py-2">
      <Text class="text-foreground text-sm">{question()}</Text>
    </View>
    {(()=>{
      const sent=promptEntry()?.sent;
      return sent?<SentInput store={props.store} turn={preview} id={preview.dot.id} sent={sent}/>:null;
    })()}
  </View>;
  if (props.part==="header") return <View class="mx-1 pt-4 pb-2 border-b border-border/50">
    <Button testID={(props.onPinnedToggle?"pinned-":"")+"history-toggle-"+row.id} class="flex-row items-center gap-2"
      accessibilityState={{expanded:open()}} accessibilityLabel={[label(),open()?session().round.hideWork:session().round.showWork].filter(Boolean).join(" · ")} onPress={toggle}>
      <ProviderIcon vendor={props.store.activeSession()?.vendor??""}/>
      <Text class={"text-xs shrink "+(row.outcome==="failed"?"text-destructive":"text-muted-foreground")}>{label()}</Text>
      <Text class="text-xs text-muted-foreground">{open()?"▾":"▸"}</Text>
    </Button>
  </View>;
  return <View class="gap-2 pb-2">
    {open() && details()?.loading?<Text class="text-xs text-muted-foreground">{session().round.loadingDetails}</Text>:null}
    {open() && details()?.error?<View class="gap-1">
      <Text class="text-xs text-destructive">{details()?.error}</Text>
      <Button testID={"history-retry-"+row.id} onPress={()=>void history.expand(preview)}>
        <Text class="text-xs text-primary-ink">{session().round.retryDetails}</Text>
      </Button>
    </View>:null}
    {open() && details()?.items?.length?<View selectable class="gap-2">
      {details()?.items?.map(item=>{
        if(item.kind==="tool_run")return <View class="gap-1">{item.calls.map(call=>{
          const result=item.results[call.toolCallId||call.id];
          const desc=describeToolCall(call,result,session().tool);
          return <View class="gap-1 rounded-md p-2 bg-muted/30">
            <Text class="text-xs text-muted-foreground">{desc.verb+" "+(desc.command||desc.filePath||call.toolName||"")}</Text>
            {result?.text?<Text class={"text-xs font-mono "+(result.isError?"text-destructive":"text-muted-foreground")}>{result.text}</Text>:null}
          </View>;
        })}</View>;
        if(item.kind!=="entry" || item===prompt())return null;
        if(item.entry.log)return <TranscriptLog store={props.store} log={item.entry.log}
          identity={item.entry.disclosureKey??item.entry} id={item.entry.id}/>;
        if(item.entry.kind==="assistant")return <HistoryAnswer store={props.store}
          scope={JSON.stringify([preview.dot.id,item.id])} text={item.entry.text}/>;
        return <Text class="text-xs text-muted-foreground">{item.entry.text}</Text>;
      })}
    </View>:<HistoryAnswer store={props.store} scope={preview.dot.id} text={preview.answer || session().round.summaryNoAnswer}/>}
  </View>;
}
