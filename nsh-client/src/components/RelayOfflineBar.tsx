import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { sidebarCatalog } from "../locale";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";

export function RelayOfflineBar(props:{store:KaxStore}) {
  const store=props.store;
  const bar=store.outage;
  const copy=()=>sidebarCatalog(store.settings().locale);
  const t=()=>copy().connection.relayOffline;
  const age=()=>bar.rosterAge()?t().asOf.replace("{{when}}",bar.rosterAge()):t().noSnapshot;
  function title() {
    try {
      const host=new URL(store.relayUrl() || "").host;
      return host?t().title+" — "+host:t().title;
    } catch {return t().title;}
  }
  return <View>{bar.visible()?
    <View testID="relay-offline" class="flex-row gap-3 px-4 py-2 items-center bg-card border-b border-border">
      <Icon name="globe" tone="muted" size={16}/>
      <View class="flex-1 gap-1">
        <Text class="text-sm font-medium text-foreground">{title()}</Text>
        <Text class="text-xs text-muted-foreground">{age()}</Text>
        <Text class="text-xs text-muted-foreground">{store.connectionState()!=="connected"?t().localUnreachable:t().localStillWorks}</Text>
        {bar.detail()?
          <Text class="text-xs text-destructive">{bar.detail()}</Text>:null}
      </View>
      <Button testID="relay-retry" accessibilityLabel={t().retryAria}
        class="rounded px-2 py-1 hover:bg-accent disabled:opacity-50"
        disabled={!store.relayAccountId() || store.relayState()==="connecting"}
        onPress={()=>void bar.retry()}>
        <Text class="text-xs text-primary">{t().retry}</Text>
      </Button>
    </View>:null}</View>;
}
