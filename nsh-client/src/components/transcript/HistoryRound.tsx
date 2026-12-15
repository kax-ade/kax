import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import type { Preview } from "../../roundIndex";
import { ProviderIcon } from "../../ui/ProviderIcon";
import { formatTurnTimestamp } from "../../ui/tokens";
import { describeToolCall } from "./ToolRun";

// File offsets and tool ids in earlier turns do not identify live actions.
// Keep disclosure local and text selectable without live approval or run controls.
export function HistoryRound(props:{store:KaxStore;preview:Preview}) {
  const history=props.store.roundHistory;
  const preview=props.preview;
  const row=preview.row;
  const open=preview.open;
  const details=()=>history.details().get(preview);
  const prompt=()=>open()?details()?.items?.find(item=>item.kind==="entry" && item.entry.kind==="user"):undefined;
  const question=()=>{
    const entry=prompt();
    return (entry?.kind==="entry"?entry.entry.text:preview.prompt)||session.round.summaryUntitled;
  };
  function toggle(){
    open.set(!open());
    if(open())void history.expand(preview);
  }
  return <View class="gap-2 py-2">
    <Text class="text-center text-muted-foreground text-[11px]">{formatTurnTimestamp(row.startedAt)}</Text>
    <View selectable class="self-end max-w-[85%] bg-muted rounded-xl px-3 py-2">
      <Text class="text-foreground text-sm">{question()}</Text>
    </View>
    <Button testID={"history-toggle-"+row.id} class="flex-row items-center gap-2 border-b border-border/50 pb-2 pt-4"
      accessibilityState={{expanded:open()}} onPress={toggle}>
      <ProviderIcon vendor={props.store.activeSession()?.vendor??""}/>
      <Text class="text-xs text-muted-foreground">{open()?session.round.hideWork:session.round.showWork}</Text>
      <Text class="text-xs text-muted-foreground">{open()?"▾":"▸"}</Text>
    </Button>
    {open() && details()?.loading?<Text class="text-xs text-muted-foreground">{session.round.loadingDetails}</Text>:null}
    {open() && details()?.error?<View class="gap-1">
      <Text class="text-xs text-destructive">{details()?.error}</Text>
      <Button testID={"history-retry-"+row.id} onPress={()=>void history.expand(preview)}>
        <Text class="text-xs text-primary-ink">{session.round.retryDetails}</Text>
      </Button>
    </View>:null}
    {open() && details()?.items?.length?<View selectable class="gap-2">
      {details()?.items?.map(item=>{
        if(item.kind==="tool_run")return <View class="gap-1">{item.calls.map(call=>{
          const result=item.results[call.toolCallId||call.id];
          const desc=describeToolCall(call,result);
          return <View class="gap-1 rounded-md p-2 bg-muted/30">
            <Text class="text-xs text-muted-foreground">{desc.verb+" "+(desc.command||desc.filePath||call.toolName||"")}</Text>
            {result?.text?<Text class={"text-xs font-mono "+(result.isError?"text-destructive":"text-muted-foreground")}>{result.text}</Text>:null}
          </View>;
        })}</View>;
        if(item.kind!=="entry" || item===prompt())return null;
        return <Text class={item.entry.kind==="assistant"?"text-sm text-foreground":"text-xs text-muted-foreground"}>{item.entry.text}</Text>;
      })}
    </View>:<View selectable>
      <Text class="text-foreground text-sm">{preview.answer || session.round.summaryNoAnswer}</Text>
    </View>}
  </View>;
}
