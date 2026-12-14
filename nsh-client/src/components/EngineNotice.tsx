import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { connection } from "../../../packages/client/src/i18n/catalogs/en/connection";
import type { KaxStore } from "../store";

export function EngineNotice(props:{store:KaxStore}) {
  const store=props.store;
  const engine=store.engine;
  const note=engine.notice;
  const down=connection.daemonStopped;
  const update=connection.daemonUpdate;
  const stopped=()=>note()?.id==="down";
  const secondary="px-2 py-1 rounded hover:bg-accent";
  const start=()=>note()?.action==="start";
  const action=()=>start()?down.start:engine.confirm()?(stopped()?down.confirm:update.confirmRestart):down.restart;
  return <View testID="engine-notice" role="alert" class="mx-2 mb-2 rounded-md px-3 py-2 gap-2 bg-warn/10">
    <Text class="text-xs font-medium text-foreground">{note()?.title}</Text>
    <Text class="text-xs text-muted-foreground">{note()?.body}</Text>
    {engine.failure()?<Text class="text-xs text-destructive">{engine.failure()}</Text>:null}
    {engine.confirm()?<Text class="text-xs text-foreground">{note()?.confirm}</Text>:null}
    <View class="flex-row flex-wrap items-center gap-1">
      {note()?.action?<Button testID="engine-action" disabled={!!engine.busy()}
        class={engine.confirm()?"rounded bg-destructive py-1 px-2":"rounded border border-border py-1 px-2 hover:bg-accent"}
        onPress={()=>void engine.perform()}>
        <Text class={engine.confirm()?"text-xs text-primary-foreground":"text-xs text-foreground"}>
          {engine.busy()==="restart"?down.restarting:engine.busy()==="start"?down.starting:action()}
        </Text>
      </Button>:null}
      {engine.confirm()?<Button testID="engine-cancel" class={secondary} onPress={engine.cancel}>
        <Text class="text-xs text-foreground">{down.cancel}</Text>
      </Button>:<>
        {stopped()?<Button testID="engine-settings" class={secondary}
          onPress={()=>store.openMachineSettings(store.daemonInfo()?.machineId || "local","daemon","local")}>
          <Text class="text-xs text-foreground">{down.openSettings}</Text>
        </Button>:null}
        <Button testID="engine-dismiss" disabled={!!engine.busy()} class={secondary} onPress={engine.dismiss}>
          <Text class="text-xs text-muted-foreground">{stopped()?down.dismiss:update.dismiss}</Text>
        </Button>
      </>}
    </View>
  </View>;
}
