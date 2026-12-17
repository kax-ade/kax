import { effect, Scroll, signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { misc } from "../../../../packages/client/src/i18n/catalogs/en/misc";
import { queuePreview } from "../../../../packages/client/src/components/transcript/queuePreview";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { TOOLTIP_CLASS } from "../../ui/tokens";

const t = session.queue;
const button = "shrink-0 px-1.5 py-1 rounded hover:bg-row-hover";
const outline = button+" border border-border";
const tip = (label:string) => <Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label}</Text></Tooltip>;

export function QueueStrip(props:{store:KaxStore}) {
  const q = props.store.queue;
  const expanded = signal(new Map<string,string>());
  const key = (id:string) => JSON.stringify([props.store.composerDraft.key(),id]);
  effect(()=>{
    const prev = expanded();
    if (!prev.size) return;
    const next = new Map(q.entries().filter(e=>prev.get(key(e.id))===e.text).map(e=>[key(e.id),e.text]));
    if (next.size !== prev.size) expanded.set(next);
  });
  function toggle(id:string,text:string) {
    const next = new Map(expanded());
    if (!next.delete(key(id))) next.set(key(id),text);
    expanded.set(next);
  }
  const count = () => q.entries().length;
  const label = (one:string, many:string) => count()===1 ? one : many.replace("{{count}}",String(count()));
  return <View testID="queue-strip" accessibilityLabel={label(t.aria_one,t.aria_other)}
    class="rounded-md border border-border bg-accent px-3 py-2 mb-1 gap-1">
    <View class="flex-row flex-wrap items-center justify-between gap-1">
      <Text class="text-xs font-medium text-foreground">{label(t.heading_one,t.heading_other)}</Text>
      {q.allowed("clear") ? <View class="flex-row gap-2 items-center">
        <Button testID="queue-flush" class={outline} onPress={()=>q.act("flush")}>
          <Text class="text-xs text-foreground">{q.busy()?t.sendNow:t.sendNowIdle}</Text>
        </Button>
        <Button testID="queue-clear" class={button} onPress={()=>q.act("clear")}>
          <Text class="text-xs text-muted-foreground">{t.clear}</Text>
        </Button>
      </View> : null}
    </View>
    <Scroll focusable accessibilityLabel={t.listAria} class="max-h-40" contentClass="gap-0.5">
      {q.entries().map(e=>{
        const preview = queuePreview(e.text);
        const truncated = preview !== e.text.trim() || e.text.trim().includes("\n");
        const full = () => truncated && expanded().get(key(e.id))===e.text;
        return <View class="gap-1">
          <View class="flex-row flex-wrap items-center min-h-6 gap-1">
            <View class="max-w-[110px]" tooltip={tip(e.name)}>
              <Text class="text-xs font-medium text-muted-foreground truncate">{e.name}</Text>
            </View>
            {e.replyCommandRunId !== undefined ? <Text class="text-[11px] text-muted-foreground">{misc.replyCommand.queuedResult}</Text> : null}
            {e.pluginOrigin ? <View class="max-w-[140px]" tooltip={tip(e.pluginOrigin.pluginId)}>
              <Text class="text-[11px] text-muted-foreground truncate">{session.transcript.composedByPlugin.replace("{{plugin}}",()=>e.pluginOrigin!.name ?? e.pluginOrigin!.pluginId)}</Text>
            </View> : null}
            <Text class="flex-1 min-w-[56px] text-xs text-foreground truncate">{full() ? "" : preview}</Text>
            {truncated ? <Button testID={"queue-toggle-"+e.id} class={button} onPress={()=>toggle(e.id,e.text)}>
              <Text class="text-xs text-muted-foreground">{full()?t.showLess:t.showMore}</Text>
            </Button> : null}
            {e.steering ? <Text class="rounded border border-border px-1 text-[11px] text-muted-foreground">{t.steering}</Text> : null}
            {q.allowed("steer",e) ? <Button class={outline} onPress={()=>q.act("steer",e)}>
              <Text class="text-xs text-foreground">{t.steerNow}</Text>
            </Button> : null}
            {q.allowed("defer",e) ? <Button class={button} onPress={()=>q.act("defer",e)}>
              <Text class="text-xs text-foreground">{t.defer}</Text>
            </Button> : null}
            {q.allowed("remove",e) ? <Button testID={"queue-remove-"+e.id} class={button} tooltip={tip(t.removeAria)}
              accessibilityLabel={t.removeAria} onPress={()=>q.act("remove",e)}><Icon name="x" size={12}/></Button> : null}
          </View>
          {full() ? <View selectable class="rounded-sm bg-background px-2 py-1">
            <Text class="text-xs text-foreground">{e.text}</Text>
          </View> : null}
        </View>;
      })}
    </Scroll>
    <Text class="text-xs text-muted-foreground">{q.entries().some(e=>e.steering)?t.explainSteer:t.explain}</Text>
  </View>;
}
