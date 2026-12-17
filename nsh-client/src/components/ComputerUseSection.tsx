import { cleanup, effect, signal, Text, untracked, View } from "nsh";
import { Button, Switch, Tooltip } from "nsh/base";
import { MachineComputerUseResult, type MachineComputerUseResultMsg } from "../../../packages/protocol/src/computer-use";
import { computerUseStatus } from "../../../packages/client/src/components/machine/computerUseStatus";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import type { KaxStore } from "../store";
import type { MachineSettingsRequest } from "../types";
import { TOOLTIP_CLASS } from "../ui/tokens";

const t=machine.computerUse;
const button="self-start h-8 px-3 border border-input rounded-md hover:bg-accent justify-center disabled:opacity-40";
const permissions={granted:t.permissionGranted,denied:t.permissionDenied,unknown:t.permissionUnknown};
type Action="read"|"install"|"grant"|"write";

export function ComputerUseSection(props:{store:KaxStore;request:MachineSettingsRequest}) {
  const store=props.store;
  const origin=()=>props.request.relay?"relay" as const:"local" as const;
  const target=()=>{
    const req=props.request;
    if (req.relay) {
      if (req.relay.url===store.relayUrl() && req.relay.accountId===store.relayAccountId() &&
          store.relayState()==="connected" && store.remoteMachines().some(m=>m.machineId===req.machineId && m.online))
        return req.machineId;
    } else if (store.connectionState()==="connected") {
      const id=store.daemonInfo()?.machineId;
      if (id && (req.machineId==="local" || req.machineId===id)) return id;
    }
  };
  const owner=()=>origin()==="local" || store.shared.manageable().has(props.request.machineId);
  const data=signal<MachineComputerUseResultMsg|null>(null);
  const busy=signal<Action|null>(null);
  const error=signal("");
  const retryRead=signal(false);
  const locked=()=>!target() || !!busy() || !owner() || !data() || data()?.resolution.unsupported!==null;
  const resolution=()=>data()!.resolution;
  const installing=()=>busy()==="install" || data()?.installing===true;
  const status=()=>computerUseStatus({...data()!,installing:installing()});
  const location=()=>resolution().driver?.path ?? resolution().installPath ?? "—";
  let job:{machine:string;id:string;timer:ReturnType<typeof setTimeout>}|undefined;
  let broadcast:MachineComputerUseResultMsg|undefined;
  function finish() {
    if (job) clearTimeout(job.timer);
    job=undefined;
    busy.set(null);
  }
  function fail(message:string,timeout=false) {
    const read=busy()==="read";
    if (broadcast) data.set(broadcast);
    broadcast=undefined;
    finish();
    retryRead.set(read);
    error.set(read?(timeout?t.unsupportedDaemon:t.readFailed.replace("{{message}}",()=>message)):message);
  }
  function send(action:Action,enabled:boolean|null=null) {
    const id=target();
    if (!id || job || (action!=="read" && locked()) || (action==="install" && installing())) return;
    error.set("");
    busy.set(action);
    broadcast=undefined;
    try {
      const request=store.computerUse(origin(),id,action,enabled);
      const timer=setTimeout(()=>{
        fail("The machine did not confirm the change. Check again before retrying.",true);
      },action==="install"?300000:20000);
      job={machine:id,id:request,timer};
    } catch (err) {fail(err instanceof Error?err.message:String(err));}
  }
  cleanup(store.watchComputerUse((source,msg)=>{
    const id=target();
    if (!id || origin()!==source || (source==="relay" && msg.sourceMachineId!==id)) return;
    if (msg.type==="session.event") {
      const ev=msg.event as {kind?:string;data?:{message?:string}}|undefined;
      if (job && job.machine===id && job.id===msg.requestId && ev?.kind==="error")
        fail(ev.data?.message || "The machine refused the request.");
      return;
    }
    if (msg.machineId!==id) return;
    const result=MachineComputerUseResult.safeParse(msg);
    if (!result.success) return;
    if (result.data.requestId===undefined) {
      if (job) broadcast=result.data;
      else {data.set(result.data);error.set("");}
      return;
    }
    if (!job || job.machine!==id || job.id!==result.data.requestId) return;
    finish();
    data.set(result.data);
    if (broadcast) send("read");
  }));
  let previous:string|undefined;
  effect(()=>{
    const id=target();
    const identity=JSON.stringify([id,origin(),props.request.relay]);
    if (previous===identity) return;
    previous=identity;
    broadcast=undefined;
    finish();
    data.set(null);
    error.set("");
    if (id) untracked(()=>send("read"));
  });
  cleanup(finish);

  const statusText={
    "machine.computerUse.statusReady":t.statusReady,
    "machine.computerUse.statusOff":t.statusOff,
    "machine.computerUse.statusUnsupported":t.statusUnsupported,
    "machine.computerUse.statusNeedsAccess":t.statusNeedsAccess,
    "machine.computerUse.statusNotInstalled":t.statusNotInstalled,
    "machine.computerUse.statusInstalling":t.statusInstalling,
  };
  return <View class="gap-3">
    <Text class="text-xs text-muted-foreground">{t.hint}</Text>
    {!target()?<Text class="text-xs text-muted-foreground">Reconnect to the selected machine to check computer use.</Text>:
      !data() && !error()?<Text class="text-xs text-muted-foreground">{t.checking}</Text>:null}
    {data()?<>
      {!owner()?<Text class="text-xs text-muted-foreground">{t.denied}</Text>:null}
      <View class="gap-1">
        <View class="flex-row gap-3">
          <Text class="text-xs text-muted-foreground w-24">{t.status}</Text>
          <Text accessibilityLiveRegion="polite" class={status()==="machine.computerUse.statusReady"?"text-xs text-foreground":"text-xs text-warn"}>{statusText[status()]}</Text>
        </View>
        <View class="flex-row gap-3">
          <Text class="text-xs text-muted-foreground w-24">{t.driver}</Text>
          <Text class="text-xs text-foreground font-mono">{resolution().driver?"cua-driver "+resolution().driver!.version:"—"}</Text>
        </View>
        <View class="flex-row gap-3">
          <Text class="text-xs text-muted-foreground w-24">{t.location}</Text>
          <View class="flex-1 min-w-0" tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{location()}</Text></Tooltip>}>
            <Text class="text-xs text-foreground font-mono truncate">{location()}</Text>
          </View>
        </View>
      </View>
      {resolution().unsupported!==null?<Text class="text-xs text-muted-foreground">{resolution().unsupported}</Text>:<>
        <View class="flex-row gap-3 items-center">
          <Switch testID="screen-switch" accessibilityLabel={t.enabledAria} checked={data()!.enabled} disabled={locked()}
            trackClass="w-9 h-5 rounded-full bg-muted checked:bg-primary p-0.5 disabled:opacity-40"
            thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-4" onChange={e=>send("write",e.checked)}/>
          <Text class="text-xs font-medium text-foreground">{t.enabled}</Text>
        </View>
        {resolution().driver?.version!==resolution().managedVersion?<View class="gap-1">
          <Button testID="screen-install" class={button} disabled={locked() || installing()} onPress={()=>send("install")}>
            <Text class="text-xs text-foreground">{installing()?t.downloading:
              (resolution().driver?t.update:t.download).replace("{{version}}",()=>resolution().managedVersion)}</Text>
          </Button>
          <Text class="text-xs text-muted-foreground">{t.downloadHint.replace("{{path}}",()=>resolution().installPath??"")}</Text>
        </View>:null}
        {resolution().driver && resolution().permissions?<View class="gap-2">
          {(["accessibility","screenRecording"] as const).map(key=><View class="flex-row gap-3">
            <Text class="text-xs text-muted-foreground w-32">{t[key]}</Text>
            <Text class="text-xs text-foreground">{permissions[resolution().permissions![key]]}</Text>
          </View>)}
          <View class="flex-row gap-2 flex-wrap">
            <Button testID="screen-grant" class={button} disabled={locked()} onPress={()=>send("grant")}>
              <Text class="text-xs text-foreground">{t.grant}</Text></Button>
            <Button testID="screen-recheck" class={button} disabled={!!busy()} onPress={()=>send("read")}>
              <Text class="text-xs text-foreground">{t.recheck}</Text></Button>
          </View>
          <Text class="text-xs text-muted-foreground">{t.grantHint}</Text>
        </View>:null}
      </>}
      {!error() && !resolution().driver && resolution().error && resolution().error!=="not installed"?
        <Text class="text-xs text-destructive">{resolution().error}</Text>:null}
    </>:null}
    {error()?<>
      <Text role="alert" class="text-xs text-destructive">{error()}</Text>
      <Button testID={retryRead()?"screen-retry":"screen-refresh"} class={button} disabled={!!busy()} onPress={()=>send("read")}>
        <Text class="text-xs text-foreground">{retryRead()?t.retry:t.recheck}</Text></Button>
    </>:null}
  </View>;
}
