import { Image, signal, Text, token, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { isLongConversation } from "../../../../packages/client/src/components/transcript/longConversation";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { TOOLTIP_CLASS } from "../../ui/tokens";

function compact(n:number) {
  if (typeof Intl !== "undefined" && Intl.NumberFormat) return new Intl.NumberFormat("en", {notation:"compact",maximumFractionDigits:1}).format(n);
  const divisor = n >= 1e6 ? 1e6 : n >= 1e3 ? 1e3 : 1;
  return String(Math.round(n*10/divisor)/10)+(divisor===1e6?"M":divisor===1e3?"K":"");
}

export function ContextMeter(props:{store: KaxStore; narrow:()=>boolean}) {
  return <View class="min-w-0 shrink">{(() => {
    const usage = props.store.activeTranscriptDisplay().usage;
    if (!usage) return null;
    const color = usage.ratio >= 0.9 ? "destructive" : isLongConversation(usage) ? "warn" : "muted-foreground";
    const percent = Math.round(usage.ratio*100);
    const exact = (n:number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g,",");
    const label = session.contextMeter.label.replace("{{used}}",exact(usage.used)).replace("{{size}}",exact(usage.size)).replace("{{percent}}",String(percent));
    const length = Math.PI*10;
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14" fill="none" stroke="white" stroke-width="2"><circle cx="7" cy="7" r="5" opacity=".25"/><circle transform="rotate(-90 7 7)" cx="7" cy="7" r="5" stroke-dasharray="'+(usage.ratio*length)+' '+length+'"/></svg>';
    return <View focusable accessibilityLabel={label} class="flex-row items-center gap-1 px-1 rounded hover:bg-accent"
      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label}</Text></Tooltip>}>
      <Image src={"data:image/svg+xml;utf8,"+encodeURIComponent(svg)} style={{width:14,height:14,tintColor:token(color)}}/>
      {props.narrow() ? null : <Text class={"shrink truncate text-xs "+(color==="destructive"?"text-destructive":color==="warn"?"text-warn":"text-muted-foreground")}>{percent+"% · "+compact(usage.used)+" / "+compact(usage.size)}</Text>}
    </View>;
  })()}</View>;
}

const dismissed = signal(new Map<string,number>());
export function LongConversationHint(props:{store: KaxStore}) {
  const t = session.longConversation;
  const store = props.store;
  return <View>{(() => {
    const usage = store.activeTranscriptDisplay().usage;
    const chat = store.activeSession();
    if (!chat || !isLongConversation(usage)) return null;
    const key = JSON.stringify([chat.origin,chat.machineId,chat.sessionId]);
    const at = dismissed().get(key);
    if (at !== undefined && usage.ratio+Number.EPSILON < at+0.1) return null;
    return <View class="flex-row items-start mb-1 gap-2 rounded-md border border-border bg-accent px-3 py-2">
      <View class="flex-1 gap-0.5">
        <Text class="text-xs text-foreground font-medium">{t.title.replace("{{percent}}",String(Math.round(usage.ratio*100)))}</Text>
        <Text class="text-xs text-muted-foreground">{t.body}</Text>
      </View>
      {chat.cwd && !store.composerBlock() ? <Button testID="context-new-chat" class="h-7 px-2 border border-border rounded justify-center"
        onPress={()=>store.openNewChatDraft(chat.cwd,chat.machineId,undefined,chat.origin)}>
        <Text class="text-xs text-foreground">{t.newChat}</Text>
      </Button> : null}
      <Button testID="dismiss-context" accessibilityLabel={t.dismiss} class="h-7 w-7 items-center justify-center hover:bg-background"
        onPress={()=>dismissed.update(prev=>new Map(prev).set(key,usage.ratio))}><Icon name="x" size={14}/></Button>
    </View>;
  })()}</View>;
}
