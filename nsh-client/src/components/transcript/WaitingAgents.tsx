import { reduceMotion, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import type { BackgroundAgents } from "../../../../packages/client/src/components/transcript/waiting-agents";
import { elapsedParts } from "../../../../packages/client/src/components/transcript/elapsed";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { summary } from "../../../../packages/client/src/i18n/catalogs/en/summary";
import { monoFamily } from "../../fonts";
import type { KaxStore } from "../../store";
import { TOOLTIP_CLASS } from "../../ui/tokens";
import { Icon } from "../../ui/icons";

const t = session.subagents;
const status = {running:t.statusRunning, done:t.statusCompleted, failed:t.statusError, cancelled:t.statusCancelled};
function duration(ms:number) {
  const p = elapsedParts(ms);
  return p.unit === "hours" ? p.hours+"h "+p.minutes+"m" :
    p.unit === "minutes" ? p.minutes+"m "+p.seconds+"s" : p.seconds+"s";
}

export function WaitingAgents(props:{store:KaxStore;agents:BackgroundAgents}) {
  const store = props.store;
  const count = props.agents.running.length;
  const heading = (count === 1 ? t.waiting_one : t.waiting_other).replace("{{count}}",String(count));
  const expanded = store.waitingExpanded;
  const pulse = reduceMotion() ? "" : " animate-pulse";
  return <View class="mt-4 gap-1">
    <Button testID="waiting-agents" accessibilityLabel={heading}
      class="flex-row items-center gap-1.5 rounded hover:bg-accent" onPress={()=>expanded.update(v=>!v)}>
      <Text class={"text-xs text-muted-foreground"+pulse}>✻</Text>
      <Text class="text-xs text-muted-foreground shrink truncate" style={{fontFamily:monoFamily()}}>{heading}</Text>
      <Icon name={expanded()?"chevronDown":"chevronRight"} size={12}/>
    </Button>
    {expanded() ? props.agents.all.map(agent=>{
      const children = store.activeSessionSubagents();
      const child = children.find(s=>s.sessionId==="agent-"+agent.subagentId || s.sessionId===agent.subagentId) ??
        children.find(s=>agent.toolCallId !== undefined && agent.toolCallId === s.parentToolCallId);
      const color = agent.status==="running"?"bg-muted-foreground"+pulse:agent.status==="failed"?"bg-destructive":
        agent.status==="cancelled"?"bg-warn":"bg-ok";
      return <View class="flex-row items-center gap-2 py-0.5">
        <View class={"h-1.5 w-1.5 rounded-full "+color}/>
        <Text class={agent.status==="failed"?"text-xs text-destructive":"text-xs text-muted-foreground"}>{status[agent.status]}</Text>
        <View class="flex-1" tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{agent.name.slice(0,500)}</Text></Tooltip>}>
          <Text class="text-xs text-foreground truncate">{agent.name}</Text>
        </View>
        {agent.durationMs !== undefined ? <Text class="text-xs text-muted-foreground">{duration(agent.durationMs)}</Text> : null}
        {agent.tokens !== undefined ? <Text class="text-xs text-muted-foreground">{summary.subagents.tokens.replace("{{count}}",String(agent.tokens))}</Text> : null}
        {store.canStopSubagent(agent) ? <Button testID={"stop-agent-"+agent.subagentId}
          onPress={()=>store.stopSubagent(agent)}><Text class="text-xs text-destructive hover:underline">{t.stop}</Text></Button> : null}
        {child ? <Button testID={"open-agent-"+agent.subagentId}
          onPress={()=>store.openSubagentInReference(child.sessionId,agent.name,child.vendor)}>
          <Text class="text-xs text-primary-ink hover:underline">{t.openInPanel}</Text>
        </Button> : null}
      </View>;
    }) : null}
  </View>;
}
