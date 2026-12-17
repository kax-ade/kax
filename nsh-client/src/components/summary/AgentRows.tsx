import { computed, effect, signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { rememberSubagentsView, subagentGroups, type SummarySubagent, type SummarySubagentsView } from "../../../../packages/client/src/components/summary/summaryModel";
import { elapsedMs, elapsedParts } from "../../../../packages/client/src/components/transcript/elapsed";
import { sessionCatalog } from "../../locale";
import { summaryCatalog } from "./panel";
import { TOOLTIP_CLASS } from "../../ui/tokens";
import type { KaxStore } from "../../store";


function duration(entry:SummarySubagent,now:number,t:ReturnType<typeof sessionCatalog>["round"]) {
  const end = entry.endedAt ?? (entry.status==="running"?new Date(now).toISOString():undefined);
  const ms = elapsedMs(entry.startedAt,end);
  if (ms===undefined || ms<0) return "";
  const p = elapsedParts(ms);
  if(p.unit==="hours")return t.durationHours.replace("{{hours}}",String(p.hours)).replace("{{minutes}}",String(p.minutes));
  if(p.unit==="minutes")return t.durationMinutes.replace("{{minutes}}",String(p.minutes)).replace("{{seconds}}",String(p.seconds));
  return t.durationSeconds.replace("{{count}}",String(p.seconds));
}

export function AgentRows(props:{store:KaxStore;rows:SummarySubagent[]}) {
  const store = props.store;
  const t=()=>summaryCatalog(store.settings().locale).subagents;
  const session=()=>sessionCatalog(store.settings().locale);
  const key = ()=>store.composerDraft.key();
  const groups = computed(()=>subagentGroups(props.rows,store.settings().summaryAgents[key()] ?? "default"));
  const now = signal(Date.now());
  const running = computed(()=>groups().running.length>0);
  effect(()=>{
    if (!running()) return;
    now.set(Date.now());
    const timer = setInterval(()=>now.set(Date.now()),1000);
    return ()=>clearInterval(timer);
  });
  function reveal(view:SummarySubagentsView) {
    store.updateSettings({summaryAgents:rememberSubagentsView(store.settings().summaryAgents,key(),view)});
  }
  function row(entry:SummarySubagent) {
    const child = ()=>store.activeSessionSubagents().find(child=>child.sessionId===entry.sessionId);
    const status = ()=>entry.status==="running"?session().agent.agentRunning:entry.status==="failed"?session().agent.agentFailed:
      entry.status==="cancelled"?session().subagents.statusCancelled:t().statusDone;
    const color = entry.status==="running"?"bg-primary":entry.status==="failed"?"bg-destructive":
      entry.status==="cancelled"?"bg-warn":"bg-ok";
    const content = <View class="flex-row gap-1.5 items-center flex-1">
      <View class={"w-1.5 h-1.5 rounded-full "+color} accessibilityLabel={status()}/>
      <View class="flex-1">
        <Text class={entry.status==="running"?"text-xs text-foreground truncate":"text-xs text-muted-foreground truncate"}>{entry.name}</Text>
        {entry.activity?<Text class="text-muted-foreground text-[11px] truncate">{entry.activity}</Text>:null}
      </View>
      <Text class="text-muted-foreground text-[11px]">{[duration(entry,now(),session().round),entry.tokens===undefined?"":
        t().tokens.replace("{{count}}",String(entry.tokens))].filter(Boolean).join(" · ")}</Text>
    </View>;
    return child()?<Button class="flex-row py-1 rounded hover:bg-row-hover"
      tooltip={<Tooltip placement="left" class={TOOLTIP_CLASS+" max-w-[280px]"}><Text class="text-xs text-popover-foreground">{t().open.replace("{{name}}",()=>entry.name)}</Text></Tooltip>}
      onPress={()=>{
        const target = child();
        if (target) store.openSubagentInReference(target.sessionId,entry.name,target.vendor);
      }}>{content}</Button>:<View class="flex-row py-1">{content}</View>;
  }
  function more(kind:"running"|"done",count?:number) {
    if (!count) return null;
    const label = ()=>kind==="running"?(count===1?t().moreRunning_one:t().moreRunning_other):(count===1?t().moreDone_one:t().moreDone_other);
    return <Button class="py-1 rounded hover:bg-row-hover" testID={"summary-subagents-more-"+kind}
      onPress={()=>reveal(kind==="running"?"allRunning":groups().next ?? "all")}>
      <Text class="text-muted-foreground text-xs">{label().replace("{{count}}",String(count))}</Text>
    </Button>;
  }
  return <View>
    {groups().running.map(row)}
    {groups().done.map(row)}
    {more("running",groups().moreRunning)}
    {more("done",groups().moreDone)}
  </View>;
}
