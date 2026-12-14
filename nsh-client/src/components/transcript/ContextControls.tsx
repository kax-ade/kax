import { Scroll, Text, View } from "nsh";
import { Button, Popover, Tooltip } from "nsh/base";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { ProviderQuotaWindowMsg } from "../../../../packages/protocol/src/context-controls";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { COMPOSER_ICON_BTN, TOOLTIP_CLASS } from "../../ui/tokens";

const t = session.contextControls;
const button = "items-center border border-border rounded-md px-2 py-1 hover:bg-accent disabled:opacity-50";
const timestamp = (value:string) => new Date(value).toLocaleString();

function QuotaWindow(props:{row:ProviderQuotaWindowMsg}) {
  const name = () => {
    const {id,label,minutes} = props.row;
    const prefix = id === "seven_day_oauth_apps" ? t.connectedApps : label;
    const span = minutes === 300 ? t.fiveHour : minutes === 10_080 ? t.weekly :
      minutes === undefined ? t.window : t.minutes.replace("{{count}}",String(minutes));
    return prefix === undefined ? span : prefix+" · "+span;
  };
  const percent = () => props.row.usedPercent;
  return <View class="rounded border border-border p-2 gap-1">
    <View class="flex-row gap-3">
      <Text class="text-xs text-foreground flex-1">{name()}</Text>
      <Text class="text-xs text-foreground">{percent() === undefined ? t.unknown :
        t.used.replace("{{percent}}",String(Math.round(percent()!*10)/10))}</Text>
    </View>
    {percent() !== undefined ? <View class="h-1.5 rounded-full overflow-hidden bg-muted">
      <View class="h-1.5 bg-primary" style={{width:`${percent() ?? 0}%`}}/>
    </View> : null}
    <Text class="text-xs text-muted-foreground">{props.row.resetsAt === undefined ? t.resetUnknown :
      t.resets.replace("{{at}}",timestamp(props.row.resetsAt))}</Text>
  </View>;
}

export function ContextControls(props:{store:KaxStore}) {
  const panel = props.store.contextControls;
  const quota = panel.quota;
  return <Popover placement="top" align="end" offset={6} margin={8}
    open={panel.visible()} onOpenChange={e => e.open ? panel.open() : panel.close()}
    popupClass="rounded-lg border border-border bg-popover shadow-md overflow-hidden"
    trigger={<Button testID="context-controls" class={COMPOSER_ICON_BTN} accessibilityLabel={t.title}
      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{t.title}</Text></Tooltip>}>
      <Icon name="gauge" size={14}/>
    </Button>}>
    <Scroll testID="context-panel" class="w-80 max-h-[380px]" contentClass="p-3 gap-3">
      <Text class="text-sm font-medium text-foreground">{t.title}</Text>
      <Text class="text-xs text-muted-foreground">{t.explanation}</Text>
      <Button testID="context-compact" class={button} disabled={!panel.allowed("compact")} onPress={()=>panel.run("compact")}>
        <Text class="text-xs text-foreground">{panel.pending()==="compact" ? t.compacting : t.compact}</Text>
      </Button>
      {panel.capabilities()?.canCompact === false || panel.busy() ?
        <Text class="text-xs text-muted-foreground">{panel.capabilities()?.canCompact === false ? t.compactUnavailable : t.wait}</Text> : null}
      {panel.requested() ? <Text class="text-xs text-foreground">{t.requested}</Text> : null}
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-xs font-medium text-foreground">{t.quota}</Text>
        <Button testID="context-refresh" class={button} disabled={!panel.allowed("quota")} onPress={()=>panel.run("quota")}>
          <Text class="text-xs text-foreground">{panel.pending()==="quota" ? t.refreshing : t.refresh}</Text>
        </Button>
      </View>
      {panel.stale() ? <Text class="text-xs text-warn">{t.stale}</Text> : null}
      {panel.error() ? <Text class="text-xs text-destructive">{panel.error()}</Text> : null}
      {quota()?.available && quota()?.windows.length ? quota()?.windows.map(row=><QuotaWindow row={row}/>) :
        <Text class="text-xs text-muted-foreground">{quota() || panel.capabilities()?.canReadQuota===false ? t.quotaUnavailable : t.notRead}</Text>}
      {quota() ? <Text class="text-xs text-muted-foreground">{t.measured.replace("{{at}}",timestamp(quota()!.measuredAt))}</Text> : null}
      {!panel.capabilities() && !panel.pending() ? <Button testID="context-retry" class={button} onPress={()=>panel.run("read")}>
        <Text class="text-xs text-foreground">{t.retry}</Text>
      </Button> : null}
    </Scroll>
  </Popover>;
}
