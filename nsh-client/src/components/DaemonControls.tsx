import { cleanup, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Switch } from "nsh/base";
import { daemonOriginNote, protocolSkew } from "../../../packages/client/src/daemon/status";
import { sidebarCatalog, settingsLabels } from "../locale";
import { settingsCost } from "../engine";
import type { KaxStore } from "../store";

const button="h-8 px-3 justify-center rounded-md border border-border hover:bg-accent disabled:opacity-50";
const label="text-xs text-foreground";
const muted="text-xs text-muted-foreground";

export function DaemonControls(props:{store:KaxStore}) {
  const store=props.store;
  const connection=()=>sidebarCatalog(store.settings().locale).connection;
  const settings=()=>settingsLabels(store.settings().locale);
  const t=()=>connection().daemonControls;
  const logText=()=>({
    en:{hide:"Hide log",empty:"Log is empty."},
    ja:{hide:"\u30ed\u30b0\u3092\u96a0\u3059",empty:"\u30ed\u30b0\u306f\u7a7a\u3067\u3059\u3002"},
    "zh-CN":{hide:"\u9690\u85cf\u65e5\u5fd7",empty:"\u65e5\u5fd7\u4e3a\u7a7a\u3002"},
  })[sidebarCatalog(store.settings().locale).language]!;
  const engine=store.engine;
  const managed=()=>!store.settings().daemonAddress;
  const status=()=>managed()?engine.status():null;
  const info=()=>status()?.state==="running"?status()?.info:undefined;
  const busy=()=>!!engine.busy() || engine.checking() || status()?.state==="starting";
  const origin=()=>engine.ours()?null:daemonOriginNote(status());
  const skew=()=>protocolSkew(status());
  const log=signal<string[]|null>(null);
  const logError=signal("");
  const staticInfo=()=>[
    [settings().quickSetup.process,info()?.pid],
    [t().portLabel,info()?.port],
    [settings().quickSetup.startedBy,info()?.startedBy],
    [settings().quickSetup.stateDirectory,info()?.stateDir],
    [settings().quickSetup.logFile,info()?.logFile],
  ].filter(([,value])=>value!==undefined);
  const versions=()=>{
    const i=info();
    if(!i) return "";
    const parts=[i.kaxVersion?"kaxd "+i.kaxVersion:"kaxd"];
    if (i.protocolVersion) parts.push("protocol "+i.protocolVersion);
    if(i.nodeVersion && !i.nodeVersion.startsWith("none")) parts.push("node "+i.nodeVersion);
    if(i.build?.commit) parts.push("build "+i.build.commit);
    return parts.join(" · ")+(i.capabilities?.length?" - "+i.capabilities.join(", "):"");
  };
  let generation=0;
  async function showLog() {
    const id=++generation;
    logError.set("");
    try {
      const lines=await engine.logs();
      if(id===generation) log.set(lines);
    } catch(e) {if(id===generation) logError.set(String(e));}
  }
  let last="";
  effect(()=>{
    const key=JSON.stringify([managed(),status()?.state,info()?.nonce]);
    if (last===key) return;
    last=key;
    generation++;
    log.set(null);
    logError.set("");
    engine.cancelOrder();
    if (status()?.state==="failed") void showLog();
  });
  cleanup(()=>{generation++;engine.cancelOrder();});
  return <View class="gap-2">
    {managed()?<>
      <View class="flex-row items-center gap-2">
        <Text class="text-sm font-medium text-foreground flex-1">{t().sectionTitle}</Text>
        {status()?.isDev?<Text class={muted}>{t().devEngine}</Text>:null}
      </View>
      <View selectable class="gap-1">
        <Text accessibilityLabel={t().stateAria} class={label}>{status()?t().stateLabels[status()!.state]+"  "+status()!.url:t().stateChecking}</Text>
        {info()?<Text accessibilityLabel={t().versionsAria} class={muted}>{versions()}</Text>:null}
        {staticInfo().map(([name,value])=><View class="flex-row gap-2">
          <Text class={muted+" w-28"}>{name}</Text><Text class={label+" font-mono flex-1"}>{value}</Text>
        </View>)}
        {origin()?<Text class="text-xs text-warn">{origin()}</Text>:null}
        {skew()?<Text class="text-xs text-warn">Protocol {skew()!.actual} differs from {skew()!.expected}.</Text>:null}
        {info() && engine.notice()?<Text class="text-xs text-warn">{engine.notice()?.body}</Text>:null}
        {status()?.error?<Text role="alert" class="text-xs text-destructive">{status()?.error?.message}</Text>:null}
        {engine.failure()?<Text role="alert" class="text-xs text-destructive">{engine.failure()}</Text>:null}
      </View>
      <View class="flex-row flex-wrap gap-2">
        {engine.notice()?.action==="start"?<Button testID="daemon-start" class={button} disabled={busy()} onPress={()=>void engine.startIfStopped()}>
          <Text class={label}>{engine.busy()==="start"?t().starting:t().start}</Text></Button>:null}
        {info() && status()?.receipt?(["stop","restart"] as const).map(action=>
          <Button testID={"daemon-"+action} class={button} disabled={busy() || !!engine.pending()} onPress={()=>void engine.manage(action)}>
            <Text class={label}>{engine.busy()===action?action==="stop"?t().stopping:t().restarting:t()[action]}</Text>
          </Button>):null}
        <Button class={button} disabled={busy()} onPress={()=>void engine.revealLog()}><Text class={label}>{t().openLogFolder}</Text></Button>
        <Button testID="daemon-log" class={button} onPress={()=>log()?log.set(null):void showLog()}>
          <Text class={label}>{log()?logText().hide:t().showFullLog}</Text>
        </Button>
      </View>
      {engine.pending()?<View class="rounded-md bg-accent p-3 gap-2">
        <Text class="text-sm font-medium text-foreground">{engine.pending()==="stop"?t().stop:t().restart}</Text>
        <Text class={label}>{settingsCost(info()?.activeSessions,connection().daemonUpdate)}</Text>
        <View class="flex-row justify-end gap-2">
          <Button testID="daemon-cancel" class={button} onPress={engine.cancelOrder}><Text class={label}>{connection().daemonUpdate.cancel}</Text></Button>
          <Button testID="daemon-confirm" class="rounded-md bg-destructive h-8 px-3 justify-center" disabled={busy()}
            onPress={()=>{const action=engine.pending();if(action) void engine.manage(action);}}>
            <Text class="text-xs text-primary-foreground">{engine.pending()==="stop"?t().stop:t().restart}</Text></Button>
        </View>
      </View>:null}
      {logError()?<Text role="alert" class="text-xs text-destructive">{logError()}</Text>:null}
      {log()?<Scroll class="h-36 rounded-md bg-accent" contentClass="p-2">
        <View selectable><Text class={muted+" font-mono"}>{log()?.join("\n")||logText().empty}</Text></View>
      </Scroll>:null}
      {status()?.mirrorEnabled!==undefined?<View class="gap-1">
        <View class="flex-row gap-2 items-center">
          <Switch testID="daemon-mirror" disabled={busy() || !!engine.pending()} checked={!!status()?.mirrorEnabled}
            accessibilityLabel={t().mirrorAria} class="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5"
            thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5" onChange={e=>void engine.setMirror(e.checked)}/>
          <Text class={label}>{t().mirrorLabel}</Text>
        </View>
        <Text accessibilityLiveRegion="polite" class={muted}>{engine.mirrorMessage(t())}</Text>
      </View>:null}
    </>:null}
  </View>;
}
