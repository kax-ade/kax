import { Scroll, Text, View, localeSettings } from "nsh";
import { Button } from "nsh/base";
import { resolveLocale } from "../../../packages/client/src/i18n/locale";
import { connection as en } from "../../../packages/client/src/i18n/catalogs/en/connection";
import { connection as ja } from "../../../packages/client/src/i18n/catalogs/ja/connection";
import { connection as zh } from "../../../packages/client/src/i18n/catalogs/zh-CN/connection";
import type { KaxStore } from "../store";
import { displayFamily } from "../fonts";
import { Icon } from "../ui/icons";
import { DragSpacer, WindowControls } from "./chrome/WindowControls";

const labels={en,ja,"zh-CN":zh};
const outline="rounded-md border border-border px-3 py-2 hover:bg-accent";

export function EnginePanel(props:{store:KaxStore}) {
  const store=props.store;
  const engine=store.engine;
  const t=()=>labels[resolveLocale(store.settings().locale,localeSettings().languages)];
  const unavailable=()=>t().daemonUnavailable;
  const managed=()=>!store.settings().daemonAddress;
  const status=()=>managed()?engine.status():null;
  const starting=()=>managed() && (engine.checking() || !!engine.busy() || status()?.state==="starting");
  const diagnosis=()=>managed() && (engine.failure() || status()?.error?.message);
  const missing=()=>!diagnosis() && (status()?.state==="stopped" || !store.connectionError());
  const retry=()=>{
    if (starting() || !store.engineBlocked()) return;
    if (managed()) void engine.poll();
    void store.connect();
  };
  const restart=()=>managed() && engine.notice()?.id==="down" && engine.notice()?.action==="restart";
  return <View class="absolute inset-0 bg-background"
    accessibilityLabel={starting()?t().engineStarting.sectionAria:unavailable().sectionAria}>
    <View class="h-10 flex-row items-center">
      {store.sidebarHidden()?<Button class="ml-2 w-6 h-6 items-center justify-center rounded hover:bg-accent"
        accessibilityLabel="Show sidebar" onPress={()=>store.toggleSidebar()}>
        <Icon name="panelLeft" size={15} tone="muted"/>
      </Button>:null}
      <DragSpacer id="engine-drag"/>
      <WindowControls store={store}/>
    </View>
    <Scroll class="flex-1" contentClass="grow items-center justify-center px-6 pb-10">
      <View class="w-full max-w-[528px] rounded-md bg-card p-6 shadow-lg">
        <View class="flex-row items-center gap-2">
          {starting()?<Icon name="loader" size={20} tone="muted"/>:null}
          <Text style={{fontFamily:displayFamily()}} class="flex-1 text-xl font-semibold text-foreground">{starting()?t().engineStarting.title:
            missing()?unavailable().titleNoDaemon:unavailable().titleFailed}</Text>
        </View>
        <Text accessibilityLiveRegion="polite" class="mt-2 text-sm text-muted-foreground">{starting()?t().engineStarting.body:
          missing()?unavailable().noDaemonBody.replace(/<\/?mono>/g,""):unavailable().failedLead}</Text>
        <View selectable class="mt-2 rounded-md bg-background px-3 py-2">
          <Text class="text-sm font-mono text-foreground">{store.attemptedUrl()}</Text>
        </View>
        {!starting()?<>
          {missing()?<Text class="mt-4 text-sm text-muted-foreground">{unavailable().manageHint}</Text>:
            <View selectable class="mt-3 gap-1">
              {diagnosis()?<Text class="text-sm text-destructive">{diagnosis()}</Text>:null}
              {store.connectionError() && store.connectionError()!==diagnosis()?
                <Text class="text-sm text-destructive">{store.connectionError()}</Text>:null}
            </View>}
          {restart() && engine.confirm()?<Text class="mt-3 text-sm text-foreground">{t().daemonStopped.confirmRestart}</Text>:null}
          <View class="mt-5 flex-row flex-wrap gap-2">
            <Button testID="engine-retry" class="rounded-md bg-primary px-3 py-2"
              accessibilityLabel={unavailable().retryAria} onPress={retry}>
              <Text class="text-sm text-primary-foreground">{unavailable().retry}</Text>
            </Button>
            <Button testID="engine-open-settings" class={outline} accessibilityLabel={unavailable().openSettingsAria}
              onPress={()=>store.openMachineSettings(store.daemonInfo()?.machineId || "local","daemon","local")}>
              <Text class="text-sm text-foreground">{unavailable().openSettings}</Text>
            </Button>
            {managed() && engine.notice()?.action==="start"?<Button testID="engine-start" class={outline}
              onPress={()=>void engine.startIfStopped()}>
              <Text class="text-sm text-foreground">{t().daemonStopped.start}</Text>
            </Button>:null}
            {restart()?<Button testID="engine-restart" class={outline} onPress={()=>void engine.perform(true)}>
              <Text class="text-sm text-destructive">{engine.confirm()?t().daemonStopped.confirm:t().daemonStopped.restart}</Text>
            </Button>:null}
            {restart() && engine.confirm()?<Button class={outline} onPress={engine.cancel}>
              <Text class="text-sm text-foreground">{t().daemonStopped.cancel}</Text>
            </Button>:null}
          </View>
        </>:null}
      </View>
    </Scroll>
  </View>;
}
