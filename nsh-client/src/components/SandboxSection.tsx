import { cleanup, platform, Scroll, signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { settings } from "../../../packages/client/src/i18n/catalogs/en/settings";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import type { KaxStore } from "../store";
import { TOOLTIP_CLASS } from "../ui/tokens";
import { Icon } from "../ui/icons";

const t=settings.quickSetup;
const button="px-3 h-8 rounded-md border border-input justify-center hover:bg-accent disabled:opacity-40";

export function SandboxSection(props:{store:KaxStore;onBusyChange?:(busy:boolean)=>void}) {
  if (platform.os!=="windows") return <Text class="text-sm text-muted-foreground">{machine.settings.sandboxUnsupported}</Text>;
  const status=signal<{ready:boolean;runtime?:string|null;reason?:string|null}|null>(null);
  const error=signal("");
  const showing=signal(false);
  const log=signal("");
  const confirm=signal(false);
  const pending=signal<"status"|"setup"|"uninstall"|"logs"|null>(null);
  const message=()=>error() || (!status()?.ready?status()?.reason:"");
  let mounted=true;
  cleanup(()=>{
    mounted=false;
    if (pending()==="setup" || pending()==="uninstall") props.onBusyChange?.(false);
  });
  async function run(action:"setup"|"uninstall"|"status"|"logs") {
    if (pending() || !mounted) return;
    if (action==="uninstall" && (!confirm() || !status()?.runtime)) return;
    const changing=action==="setup" || action==="uninstall";
    pending.set(action);
    if (changing) props.onBusyChange?.(true);
    try {
      if (action==="logs") {
        const detail=await props.store.sandbox("logs");
        if (mounted) log.set(detail || "No sandbox setup logs yet.");
        return;
      }
      error.set("");
      log.set("");
      showing.set(false);
      confirm.set(false);
      if (changing) {
        const output=await props.store.sandbox(action);
        if (!mounted) return;
        log.set(output);
        status.set(null);
      }
      const next=JSON.parse(await props.store.sandbox("status"));
      if (!mounted) return;
      if (typeof next?.ready!=="boolean" || (next.reason!=null && typeof next.reason!=="string") ||
          (next.runtime!=null && typeof next.runtime!=="string")) throw Error("Invalid sandbox status.");
      status.set(next);
    } catch (err) {
      if (mounted) (action==="logs"?log:error).set(err instanceof Error?err.message:String(err));
    } finally {
      if (mounted) pending.set(null);
      if (changing && mounted) props.onBusyChange?.(false);
    }
  }
  void run("status");
  return <View class="border border-divider p-4 gap-3">
    <View class="flex-row gap-2 items-center flex-wrap">
      <Icon name="shield" size={18} tone="muted"/>
      <Text class="text-sm text-foreground font-medium flex-1 min-w-32">{t.sandbox}</Text>
      {error()?<Button testID="sandbox-refresh" class={button} disabled={!!pending()} accessibilityLabel={t.refresh}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{t.refresh}</Text></Tooltip>}
        onPress={()=>void run("status")}><Text class="text-xs text-foreground">{t.refresh}</Text></Button>:null}
      {!confirm()?<>
        {!status()?.ready?<Button testID="sandbox-setup" class={button} disabled={!!pending()}
          onPress={()=>void run("setup")}><Text class="text-xs text-foreground">{t.sandboxSetup}</Text></Button>:null}
        {status()?.runtime?<Button testID="sandbox-uninstall" class={button} disabled={!!pending()}
          onPress={()=>confirm.set(true)}><Text class="text-xs text-foreground">{t.sandboxUninstall}</Text></Button>:null}
      </>:null}
    </View>
    {confirm()?<>
      <Text class="text-sm text-foreground">{t.sandboxUninstallConfirm}</Text>
      <View class="flex-row gap-2 flex-wrap">
        <Button testID="sandbox-cancel" class={button} disabled={!!pending()} onPress={()=>confirm.set(false)}>
          <Text class="text-xs text-foreground">{t.sandboxUninstallCancel}</Text>
        </Button>
        <Button testID="sandbox-confirm" class={button+" bg-destructive/15"} disabled={!!pending()}
          onPress={()=>void run("uninstall")}><Text class="text-xs text-destructive">{t.sandboxUninstall}</Text></Button>
      </View>
    </>:null}
    {status()?<Text class="text-xs text-muted-foreground">{status()?.ready?t.sandboxReady:t.sandboxNeedsSetup}</Text>:null}
    {pending()?<Text class="text-xs text-muted-foreground" accessibilityLiveRegion="polite">
      {pending()==="setup"?t.sandboxSettingUp:pending()==="uninstall"?t.sandboxUninstalling:t.checking}
    </Text>:message()?<>
      <Text role="alert" class="text-xs text-destructive">{message()}</Text>
      <Button testID="sandbox-logs" class="self-start" onPress={()=>{
        showing.set(!showing());
        if (showing() && !log()) void run("logs");
      }}><Text class="text-xs text-primary underline">{t.sandboxShowLogs}</Text></Button>
    </>:status()?.ready?<Text class="text-xs text-ok">{t.sandboxSuccess}</Text>:null}
    {showing() && log()?<Scroll accessibilityLabel={t.sandboxLogAria} class="max-h-64 bg-muted rounded-md" contentClass="p-3">
      <Text class="text-xs font-mono text-foreground">{log()}</Text>
    </Scroll>:null}
  </View>;
}
