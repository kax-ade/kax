import { Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { ICON_BTN_24, TOOLTIP_CLASS } from "../../ui/tokens";

export function CleanupThreatHint(props:{store:KaxStore}) {
  const t = session.cleanupThreat;
  return <View>{(() => {
    const hint = props.store.cleanupHint();
    if (!hint) return null;
    const title = hint.days===0 ? t.titleToday :
      (hint.days===1 ? t.title_one : t.title_other).replace("{{days}}",String(hint.days));
    return <View testID="cleanup-threat-hint" accessibilityLiveRegion="polite"
      class="flex-row items-start mb-1 gap-2 rounded-md border border-border bg-accent px-3 py-2">
      <Icon name="shield" size={14}/>
      <View class="flex-1 gap-0.5">
        <Text class="text-xs text-foreground font-medium">{title}</Text>
        <Text class="text-xs text-muted-foreground">{t.body}</Text>
        {hint.error?<Text class="text-xs text-destructive">{hint.error}</Text>:null}
      </View>
      {hint.writable?<Button testID="cleanup-threat-keep-copy" disabled={hint.pending}
        class="h-7 px-2 rounded border border-border bg-background hover:bg-accent disabled:opacity-50 justify-center"
        onPress={()=>props.store.keepCopy(hint.key)}>
        <Text class="text-xs text-foreground">{hint.pending?t.keeping:t.keepCopy}</Text>
      </Button>:null}
      <Button testID="cleanup-threat-dismiss" accessibilityLabel={t.dismiss} class={ICON_BTN_24}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{t.dismiss}</Text></Tooltip>}
        onPress={()=>props.store.dismissThreat(hint.key)}><Icon name="x" size={12}/></Button>
    </View>;
  })()}</View>;
}
