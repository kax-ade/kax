import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { Input } from "../ui/Input";
import { MachineProviderAccountsResult, type MachineProviderAccountsResultMsg } from "../../../packages/protocol/src/provider-accounts";
import { MachineCodexDaemonResult } from "../../../packages/protocol/src/codex-daemon";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import type { KaxStore } from "../store";
import type { VendorName } from "../types";
import { Icon } from "../ui/icons";

const t=machine.providers.accounts;
const d=machine.providers.codexDaemon;
const button="border border-border px-2.5 py-1.5 rounded-md hover:bg-row-hover disabled:opacity-50";
const muted="text-xs text-muted-foreground";
type Action="read"|"select"|"quota"|"retire"|"create"|"restart";
type Host={origin:"local"|"relay";id:string};

export function ProviderAccounts(props:{store:KaxStore;host:Host;vendor:VendorName;checking:boolean}) {
  const store=props.store;
  const snapshot=signal<MachineProviderAccountsResultMsg|null>(null);
  const name=signal("");
  const error=signal("");
  const notice=signal("");
  const restarted=signal(false);
  const confirming=signal(false);
  const pending=signal<Action|null>(null);
  const now=signal(Date.now());
  const timer=setInterval(()=>now.set(Date.now()),30000);
  const offline=()=>!!store.searchOffline(props.host.origin,props.host.id);
  const owner=()=>props.host.origin==="local" || store.ownsPromptSettings(props.host.id);
  const identity=computed(()=>JSON.stringify([props.host.origin,props.host.id,props.vendor,offline(),owner(),
    store.pluginContext(props.host.origin)]));
  const selected=()=>snapshot()?.selected.find(s=>s.vendor===props.vendor)?.accountId;
  const accounts=()=>snapshot()?.accounts.filter(a=>a.vendor===props.vendor)??[];
  const disabled=()=>!!pending() || offline() || !owner();
  const canRestart=()=>!disabled() && !props.checking && props.vendor==="codex" &&
    !store.machineWriteBlock(props.host.origin,props.host.id);
  let deadline:ReturnType<typeof setTimeout>|undefined;
  let key="";
  let request="";
  let closed=false;
  function finish() {
    clearTimeout(deadline);
    request="";
    pending.set(null);
  }
  function failure(message:string) {
    if (pending()==="restart") notice.set(message);
    else error.set(message);
    finish();
  }
  function run(action:Action,value:string|null=null) {
    if (closed || key!==identity() || disabled() || props.vendor==="gemini") return;
    if (action==="restart") {
      if (!confirming() || !canRestart()) return;
      confirming.set(false);
      restarted.set(false);
      notice.set("");
    } else {
      if (action!=="read" && !snapshot()) return;
      error.set("");
    }
    pending.set(action);
    try {
      const {origin,id}=props.host;
      request=store.providerControl(origin,id,action,props.vendor,value);
      deadline=setTimeout(()=>failure(action==="restart"?"machine.codexDaemon.restart "+id+" timeout":t.errorTimeout),
        action==="restart"?40000:10000);
    } catch (e) {failure(e instanceof Error?e.message:String(e));}
  }
  function create() {
    const value=name().trim();
    if (value && value.length<=64) run("create",value);
  }
  cleanup(store.onProviderControl((from,msg)=>{
    if (!request || key!==identity() || msg.requestId!==request || from!==props.host.origin ||
        (from==="relay" && msg.sourceMachineId!==props.host.id)) return;
    if (msg.type==="session.event") {
      const event=msg.event as {kind?:string;data?:{message?:string;denied?:string}};
      if (event?.kind!=="error") return;
      if (event.data?.denied==="native-account-owner-required") {
        snapshot.set(null);
        name.set("");
        failure(t.ownerOnly);
      } else failure(event.data?.message || t.errorDisconnected);
      return;
    }
    if (msg.machineId!==props.host.id) return;
    if (pending()==="restart") {
      if (!MachineCodexDaemonResult.safeParse(msg).success) return;
      restarted.set(true);
      notice.set(d.restarted);
    } else {
      const parsed=MachineProviderAccountsResult.safeParse(msg);
      if (!parsed.success) return;
      snapshot.set(parsed.data);
    }
    finish();
  }));
  effect(()=>{
    const next=identity();
    if (next===key) return;
    key=next;
    untracked(()=>{
      finish();
      snapshot.set(null);
      name.set("");
      confirming.set(false);
      notice.set("");
      error.set(offline()?t.errorDisconnected:!owner()?t.ownerOnly:"");
      run("read");
    });
  });
  cleanup(()=>{closed=true;clearInterval(timer);finish();});
  return <View class="gap-3">
    {props.vendor==="codex"?<View class="gap-2">
      <Button class={button+" self-start flex-row items-center gap-1"} testID="restart-codex" disabled={!canRestart()}
        onPress={()=>confirming.set(true)}>
        <Icon name={pending()==="restart"?"loader":"refresh"} size={14}/>
        <Text class="text-xs text-foreground">{pending()==="restart"?d.restarting:d.restart}</Text>
      </Button>
      {notice()?<Text role={restarted()?undefined:"alert"} accessibilityLiveRegion="polite" class={restarted()?muted:"text-xs text-destructive"}>{notice()}</Text>:null}
      {confirming()?<Dialog open accessibilityLabel={d.restart} backdropClass="bg-black/50"
        class="m-auto w-[448px] max-w-[90%] p-5 gap-3 rounded-xl shadow-lg bg-background"
        onOpenChange={e=>{if (!e.open) confirming.set(false);}}>
        <Text class="text-base font-semibold text-foreground">{d.restart}</Text>
        <Text class="text-sm text-muted-foreground">{d.confirmBody}</Text>
        <View class="flex-row gap-2 justify-end">
          <Button class={button} testID="restart-cancel" onPress={()=>confirming.set(false)}><Text class="text-sm text-foreground">{d.cancel}</Text></Button>
          <Button class="bg-primary px-3 py-1.5 rounded-md" testID="restart-confirm" disabled={!canRestart()} onPress={()=>run("restart")}>
            <Text class="text-sm text-primary-foreground">{d.confirm}</Text>
          </Button>
        </View>
      </Dialog>:null}
    </View>:null}
    <View class="rounded-md border border-border p-3 gap-3">
      <Text class="text-sm font-semibold text-foreground">{t.title}</Text>
      <Text class={muted}>{t.hint}</Text>
      <View class="flex-row flex-wrap items-center gap-2">
        <Button testID="account-refresh" class={button} disabled={disabled()} onPress={()=>run("read")}>
          <Text class="text-xs text-foreground">{t.refresh}</Text>
        </Button>
        {snapshot()?<Button class={button} testID="account-ambient" disabled={disabled() || !selected()} onPress={()=>run("select")}>
          <Text class="text-xs text-foreground">{t.ambient}</Text>
        </Button>:null}
        {snapshot() && !selected()?<Text class={muted}>{t.ambientSelected}</Text>:null}
      </View>
      {error()?<Text class="text-xs text-destructive" role="alert">{error()}</Text>:null}
      {accounts().map(a=><View class="rounded-md border border-border p-3 gap-2">
        <View class="flex-row flex-wrap gap-2">
          <Text class="text-xs text-foreground font-semibold">{a.name}</Text>
          {selected()===a.id?<Text class={muted}>{t.selected}</Text>:null}
          {a.retired?<Text class={muted}>{t.retired}</Text>:null}
          {a.sealed?<Text class={muted}>{t.sealed}</Text>:null}
          {a.loginPending?<Text class={muted}>{t.interrupted}</Text>:null}
        </View>
        {!a.retired && !a.loginPending && !a.sealed?<View class="gap-1">
          <Text class={muted}>{t.login.replace("{{machine}}",()=>store.machineDisplayName(props.host.id,props.host.origin))}</Text>
          <Text class="text-xs text-foreground font-mono">{"kax provider-accounts login "+a.vendor+" "+a.id}</Text>
        </View>:null}
        {a.lastQuota?<View class="gap-1">
          <Text class={muted}>{t.measured.replace("{{time}}",new Date(a.lastQuota.measuredAt).toLocaleString())+
            (now()-Date.parse(a.lastQuota.measuredAt)>300000?" · "+t.stale:"")}</Text>
          {!a.lastQuota.available?<Text class={muted}>{t.unavailable}</Text>:null}
          {a.lastQuota.windows.map(w=><Text class={muted}>{(w.label??w.id)+": "+
            (w.usedPercent===undefined?t.unknown:t.used.replace("{{percent}}",String(w.usedPercent)))+
            (w.resetsAt?" · "+t.resets.replace("{{time}}",new Date(w.resetsAt).toLocaleString()):"")}</Text>)}
        </View>:<Text class={muted}>{t.unmeasured}</Text>}
        <View class="flex-row flex-wrap gap-2">
          <Button testID="account-select" class={button} disabled={disabled() || a.retired || a.loginPending || selected()===a.id}
            onPress={()=>run("select",a.id)}><Text class="text-xs text-foreground">{t.select}</Text></Button>
          <Button testID="account-quota" class={button} disabled={disabled()} onPress={()=>run("quota",a.id)}>
            <Text class="text-xs text-foreground">{t.quota}</Text>
          </Button>
          <Button testID="account-retire" class={button} disabled={disabled() || a.retired} onPress={()=>run("retire",a.id)}>
            <Text class="text-xs text-foreground">{t.retire}</Text>
          </Button>
        </View>
      </View>)}
      {snapshot()?<View class="flex-row items-center gap-2">
        <Input testID="account-name" class="flex-1 h-8 border border-input rounded-md text-sm px-2 text-foreground"
          accessibilityLabel={t.name} placeholder={t.name} maxLength={64} value={name()} disabled={disabled()}
          onChange={e=>name.set(e.value)} onSubmit={create}/>
        <Button class={button} testID="account-create" disabled={disabled() || !name().trim()} onPress={create}>
          <Text class="text-xs text-foreground">{t.create}</Text>
        </Button>
      </View>:null}
      <Text class={muted}>{t.retireHint}</Text>
    </View>
  </View>;
}
