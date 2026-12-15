import { computed, effect, signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { Input } from "../ui/Input";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import { subagentDurationMs } from "../../../packages/client/src/components/transcript/subagents";
import { elapsedParts } from "../../../packages/client/src/components/transcript/elapsed";
import { truncateForTooltip } from "../../../packages/client/src/lib/tooltip";
import type { KaxStore } from "../store";
import { chatTitle } from "../sessionView";
import { providerLabel } from "../ui/ProviderIcon";
import { TOOLTIP_CLASS } from "../ui/tokens";

const t=session.subagents;
const link="text-xs text-muted-foreground hover:text-foreground hover:underline";
const tip=(label:string|(()=>string))=><Tooltip class={TOOLTIP_CLASS}>
  <Text class="text-xs text-popover-foreground">{truncateForTooltip(typeof label==="string"?label:label())}</Text>
</Tooltip>;
type Props={store:KaxStore};

export function SubagentHeader(props:Props) {
  const info=props.store.inspectedChild;
  const run=()=>info()?.run;
  const parent=()=>info()?chatTitle(info()!.parent):"";
  const act=(kind:"parent"|"stop"|"background"|"ask"|"refresh")=>props.store.childAction(info()?.key??"",kind);
  const live=computed(()=>run()?.status==="running" && !run()?.endedAt);
  const clock=signal(Date.now());
  effect(()=>{
    if (!live()) return;
    clock.set(Date.now());
    const id=setInterval(()=>clock.set(Date.now()),1000);
    return ()=>clearInterval(id);
  });
  const status=()=>{
    const row=run();
    if (!row) return "";
    const label={running:t.statusRunning,completed:t.statusCompleted,failed:t.statusError,cancelled:t.statusCancelled}[row.status];
    if (!row.endedAt && row.status!=="running") return label;
    const ms=subagentDurationMs(row,clock());
    if (ms===undefined) return label;
    const p=elapsedParts(ms);
    return label+" · "+(p.unit==="hours"?p.hours+"h "+p.minutes+"m":p.unit==="minutes"?p.minutes+"m "+p.seconds+"s":p.seconds+"s");
  };
  return <View class="gap-1 px-3 py-1.5 border-b border-border" accessibilityLabel={t.headerAria}>
    <View class="flex-row items-center gap-1.5">
      <Text class="text-xs text-muted-foreground">{t.headerOf}</Text>
      <Button testID="subagent-header-parent" class="max-w-[45%] shrink" tooltip={tip(parent)} onPress={()=>act("parent")}>
        <Text class="text-xs text-foreground font-medium truncate hover:underline">{parent()}</Text>
      </Button>
      {run()?.agentType || run()?.nickname?<Text class="text-xs text-foreground truncate">{"· "+run()?.name}</Text>:null}
      <View class="flex-1" tooltip={run()?tip(()=>run()?.prompt??run()?.description??""):undefined}>
        <Text class="text-xs text-muted-foreground truncate">{run()?.description??""}</Text>
      </View>
    </View>
    <View class="flex-row flex-wrap items-center gap-3">
      <Text class={"text-xs flex-1 truncate "+(run()?.status==="failed"?"text-destructive":"text-muted-foreground")}>{status()}</Text>
      {info()?.controls.stop?<Button testID="subagent-stop" tooltip={tip(t.stopAria)} accessibilityLabel={t.stopAria} onPress={()=>act("stop")}>
        <Text class="text-xs text-destructive hover:underline">{t.stop}</Text></Button>:null}
      {info()?.controls.background?<Button testID="subagent-background" tooltip={tip(t.backgroundAria)} accessibilityLabel={t.backgroundAria} onPress={()=>act("background")}>
        <Text class={link}>{t.background}</Text></Button>:null}
      <Button testID="subagent-ask" tooltip={tip(()=>info()?.reason??t.askParentAria)} accessibilityLabel={t.askParentAria}
        accessibilityState={{disabled:!!info()?.reason}} class={info()?.reason?"opacity-50":""} onPress={()=>act("ask")}>
        <Text class={link}>{t.askParent}</Text></Button>
      <Button testID="subagent-refresh" tooltip={tip(t.refreshAria)} accessibilityLabel={t.refreshAria} onPress={()=>act("refresh")}>
        <Text class={link}>{t.refresh}</Text></Button>
    </View>
  </View>;
}

export function SubagentComposer(props:Props) {
  const info=props.store.inspectedChild;
  const key=computed(()=>info()?.key);
  const canInput=computed(()=>!!info()?.controls.input);
  const draft=signal("");
  effect(()=>{key();draft.set("");});
  function send(){
    if (props.store.childAction(key()??"","input",draft())) draft.set("");
  }
  return <View class="px-3 py-2">
    {canInput()?<View class="flex-row gap-2 items-center rounded-md border border-border p-2">
      <Input testID="subagent-input" class="text-xs flex-1 text-foreground" accessibilityLabel={t.inputAria}
        placeholder={t.inputPlaceholder} value={draft()} onChange={e=>draft.set(e.value)} onSubmit={send}/>
      <Button testID="subagent-input-send" class="px-2 py-1 rounded-md bg-accent disabled:opacity-40" disabled={!draft().trim()} onPress={send}>
        <Text class="text-xs text-foreground">{t.inputSend}</Text></Button>
    </View>:<View testID="subagent-read-only" class="p-2 bg-accent rounded-md items-start" accessibilityLabel={t.readOnlyAria}>
      <Text class="text-xs text-muted-foreground">{t.readOnly.replaceAll("{{vendor}}",providerLabel(info()?.child.vendor??""))}</Text>
      <Button onPress={()=>props.store.childAction(key()??"","parent")}>
        <Text class="text-xs text-foreground underline">{t.openParent.replace("{{title}}",()=>info()?chatTitle(info()!.parent):"")}</Text>
      </Button>
    </View>}
  </View>;
}
