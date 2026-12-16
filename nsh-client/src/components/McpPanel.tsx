import { Scroll, Text, View } from "nsh";
import { Button, Dialog, Tooltip } from "nsh/base";
import { sessionCatalog } from "../locale";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { COMPOSER_ICON_BTN, TOOLTIP_CLASS } from "../ui/tokens";

const copy=(store:KaxStore)=>sessionCatalog(store.settings().locale).mcp;
const count = (n:number,one:string,many:string)=>(n===1?one:many).replace("{{count}}",String(n));
function label(store:KaxStore) {
  const t=copy(store);
  const {connected,broken,pending} = store.mcp.summary();
  return [
    connected ? count(connected,t.connected_one,t.connected_other) : "",
    broken ? count(broken,t.broken_one,t.broken_other) : "",
    pending ? count(pending,t.pending_one,t.pending_other) : "",
  ].filter(Boolean).join(" · ") || t.noneYet;
}

export function McpStrip(props:{store:KaxStore}) {
  const failed = ()=>props.store.mcp.summary().broken;
  const summary = ()=>copy(props.store).open+": "+label(props.store);
  return <Button testID="mcp-strip" accessibilityLabel={summary()} onPress={()=>props.store.openMcp()}
    class={COMPOSER_ICON_BTN+" relative"} tooltip={<Tooltip class={TOOLTIP_CLASS}>
      <Text class="text-xs text-popover-foreground">{summary()}</Text>
    </Tooltip>}>
    <Icon name="plug" size={14} tone={failed()?"destructive":"muted"}/>
    {failed() ? <View class="absolute -top-0.5 -right-0.5 h-3.5 min-w-3.5 items-center justify-center rounded-full bg-destructive">
      <Text class="text-[10px] font-semibold text-destructive-foreground">{String(failed())}</Text>
    </View> : null}
  </Button>;
}

export function statusLabel(status:string,t= sessionCatalog("en").mcp) {
  switch(status) {
    case "connected":return t.statusConnected;
    case "pending":return t.statusPending;
    case "needs-auth":return t.statusNeedsAuth;
    case "failed":return t.statusFailed;
    case "disabled":return t.statusDisabled;
    default:return status;
  }
}

export function McpPanel(props:{store:KaxStore}) {
  const {store} = props;
  const panel = store.mcp;
  const t=()=>copy(store);
  function empty() {
    if (!store.activeSession() || store.draftMode()) return t().noSession;
    return panel.status() ? t().none : t().unknown+"\n"+t().unknownHint;
  }
  return <View class="flex-1">
    <Scroll testID="mcp-panel" accessibilityLabel={t().paneTitle} class="flex-1" contentClass="p-3 gap-2">
      <Text class="text-sm font-medium text-foreground">{t().paneTitle}</Text>
      <Text class="text-xs text-muted-foreground">{panel.rows().length ? label(store) : empty()}</Text>
      {panel.rows().map(row=>{
        const broken = row.status==="failed" || row.status==="needs-auth";
        const dot = broken ? "bg-destructive" : row.status==="connected" ? "bg-ok" :
          row.status==="pending" ? "bg-warn" : "bg-muted-foreground";
        const action = ()=>(panel.canRefresh()?t().refreshAria:t().reconnectAria).replace("{{name}}",()=>row.name);
        return <View class={"rounded-md border px-2 py-1.5 gap-1 "+(broken?"border-destructive/50":"border-border")}>
          <View class="flex-row items-center gap-2">
            <View class={"w-2 h-2 rounded-full "+dot}/>
            <Text class="text-xs font-medium text-foreground flex-1 truncate">{row.name}</Text>
            <Text class="text-xs text-muted-foreground">{panel.pending()===row.name?t().refreshing:statusLabel(row.status,t())}</Text>
            <Button testID={"mcp-check-"+row.name} accessibilityLabel={action()} disabled={!panel.enabled()}
              class="p-1 rounded hover:bg-accent disabled:opacity-50" onPress={()=>panel.ask(row.name)}
              tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">
                {panel.canRefresh()?t().refreshHint:t().reconnectHint}
              </Text></Tooltip>}>
              <Icon name={panel.pending()===row.name?"loader":"refresh"} size={14}/>
            </Button>
          </View>
          {row.origin==="session" || row.origin==="vendor" || row.tools!==undefined || row.error ? <View selectable class="pl-4 gap-1">
            <View class="flex-row gap-2">
              {row.origin==="session" || row.origin==="vendor" ? <Text class="text-xs text-muted-foreground">
                {row.origin==="session"?t().originSession:t().originVendor}
              </Text> : null}
              {row.tools!==undefined ? <Text class="text-xs text-muted-foreground">{count(row.tools,t().tools_one,t().tools_other)}</Text>:null}
            </View>
            {row.error ? <Text class="text-xs text-destructive">{row.error}</Text>:null}
          </View> : null}
        </View>;
      })}
      <Text class="text-xs text-muted-foreground">{t().readOnly}</Text>
    </Scroll>
    {panel.confirming() ? <Dialog open accessibilityLabel={t().restartTitle} backdropClass="bg-black/50"
      onOpenChange={e=>{if (!e.open) panel.cancel();}}
      class="w-[448px] max-w-[94%] m-auto p-5 gap-4 rounded-xl border border-border bg-background">
      <Text class="text-lg font-semibold text-foreground">{t().restartTitle}</Text>
      <Text class="text-sm text-muted-foreground">{t().restartBody.replace("{{name}}",()=>panel.confirming() ?? "")}</Text>
      <View class="flex-row justify-end gap-2">
        <Button class="rounded-md px-3 py-2 bg-muted" onPress={()=>panel.cancel()}>
          <Text class="text-xs text-foreground">{t().restartCancel}</Text>
        </Button>
        <Button testID="mcp-confirm" class="rounded-md px-3 py-2 bg-primary" onPress={()=>panel.confirm()}>
          <Text class="text-xs text-primary-foreground">{t().restartConfirm}</Text>
        </Button>
      </View>
    </Dialog> : null}
  </View>;
}
