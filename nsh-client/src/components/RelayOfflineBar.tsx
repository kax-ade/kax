import { effect, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { connection } from "../../../packages/client/src/i18n/catalogs/en/connection";
import { localBinding } from "../sessionView";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { formatRelativeTime } from "../ui/tokens";

export function RelayOfflineBar(props:{store:KaxStore}) {
  const store=props.store;
  const bar=store.outage;
  const t=connection.relayOffline;
  const age=signal("");
  effect(()=>{
    const at=bar.lastRoster();
    if (!bar.visible()) return;
    if (!at) {age.set(t.noSnapshot);return;}
    const date=new Date(at).toISOString();
    const refresh=()=>age.set(t.asOf.replace("{{when}}",formatRelativeTime(date)));
    refresh();
    const timer=setInterval(refresh,30000);
    return ()=>clearInterval(timer);
  });
  function title() {
    try {
      const host=new URL(store.relayUrl() || "").host;
      return host?t.title+" — "+host:t.title;
    } catch {return t.title;}
  }
  return <View>{bar.visible()?
    <View testID="relay-offline" class="flex-row gap-3 px-4 py-2 items-center bg-card border-b border-border">
      <Icon name="globe" tone="muted" size={16}/>
      <View class="flex-1 gap-1">
        <Text class="text-sm font-medium text-foreground">{title()}</Text>
        <Text class="text-xs text-muted-foreground">{age()}</Text>
        <Text class="text-xs text-muted-foreground">{store.connectionState()!=="connected"?t.localUnreachable:
          localBinding(store)?t.localStillWorks:"Local projects are still available."}</Text>
        {store.relayState()==="error" && store.relayError()?
          <Text class="text-xs text-destructive">{store.relayError()}</Text>:null}
      </View>
      <Button testID="relay-retry" accessibilityLabel={t.retryAria}
        class="rounded px-2 py-1 hover:bg-accent disabled:opacity-50"
        disabled={!store.relayAccountId() || store.relayState()==="connecting"}
        onPress={()=>void bar.retry()}>
        <Text class="text-xs text-primary">{t.retry}</Text>
      </Button>
    </View>:null}</View>;
}
