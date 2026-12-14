import { cleanup, computed, effect, openUrl, Scroll, signal, Text, View, type ScrollRef } from "nsh";
import { Button, Dialog, Tooltip } from "nsh/base";
import {
  MachineProviderCliPlan, MachineProviderCliOutput, MachineProviderCliUpdated, type MachineProviderCliPlanMsg,
} from "../../../packages/protocol/src/provider-cli";
import { CLI_COMMANDS, describeCliProcess } from "../../../packages/client/src/components/machine/cliProcess";
import { PROVIDER_INSTALL_URLS } from "../../../packages/client/src/components/machine/providerRecommendations";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import { workspace } from "../../../packages/client/src/i18n/catalogs/en/workspace";
import type { providerPrograms } from "./ProviderExecutable";
import { Icon } from "../ui/icons";
import { providerLabel } from "../ui/ProviderIcon";
import { TOOLTIP_CLASS } from "../ui/tokens";

const t=machine.providers.cliUpdate;
const button="px-3 py-1.5 border border-border rounded-md hover:bg-row-hover disabled:opacity-50";
const muted="text-xs text-muted-foreground";

export function ProviderCliUpdate(props:{state:ReturnType<typeof providerPrograms>}) {
  const s=props.state;
  const store=s.store;
  const plan=signal<MachineProviderCliPlanMsg|null>(null);
  const busy=signal<"checking"|"updating"|null>(null);
  const result=signal("");
  const ok=signal(false);
  const command=signal("");
  const output=signal("");
  let follow=true;
  let scroll:ScrollRef|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let request="";
  let closed=false;
  const label=(value:string)=>value.replaceAll("{{vendor}}",providerLabel(s.vendor()));
  const enabled=()=>!!s.host() && !!s.program()?.path && s.vendor()!=="gemini" && !s.locked();
  const context=computed(()=>{
    const h=s.host();
    return JSON.stringify([h?.id,h?.origin,h && store.pluginContext(h.origin),s.vendor()]);
  });
  const executable=computed(()=>JSON.stringify([s.program()?.path,s.program()?.configVersion]));
  let reviewed="";
  let key=context();
  function finish(message:string,success=false) {
    clearTimeout(timer);
    request="";
    ok.set(success);
    result.set(message);
    busy.set(null);
  }
  function fail(message:string) {
    finish(t.failed.replace("{{message}}",()=>message));
  }
  function close() {
    if (busy()) return;
    plan.set(null);
    result.set("");
    command.set("");
    output.set("");
  }
  effect(()=>{
    const next=context();
    const changed=(!enabled() || executable()!==reviewed) && (busy()==="checking" || !!plan());
    if (next===key && !changed) return;
    key=next;
    finish("");
    close();
  });
  cleanup(()=>{closed=true;clearTimeout(timer);});
  function send(confirm:boolean) {
    const h=s.host();
    const scope=plan();
    if (!h || !enabled() || busy() || key!==context() || closed || confirm!==!!scope) return;
    if (scope && (scope.vendor!==s.vendor() || scope.machineId!==h.id || reviewed!==executable())) return;
    reviewed=executable();
    busy.set(scope?"updating":"checking");
    result.set("");
    if (scope) {
      follow=true;
      output.set("");
      command.set(scope.command.join(" "));
      plan.set(null);
    }
    try {
      request=store.providerCli(h.origin,h.id,s.vendor(),scope?JSON.stringify(scope):null);
      timer=setTimeout(()=>fail("The machine did not respond in time."),scope?630000:15000);
    } catch(err) {fail(err instanceof Error?err.message:String(err));}
  }
  cleanup(store.onProviderControl((from,msg)=>{
    const h=s.host();
    if (!h || !request || key!==context() || msg.requestId!==request || h.origin!==from ||
        (from==="relay" && msg.sourceMachineId!==h.id)) return;
    if (msg.type==="session.event") {
      const event=msg.event as {kind?:string;data?:{message?:string}};
      if (event?.kind==="error") fail(event.data?.message??"The machine refused the update.");
      return;
    }
    if (msg.vendor!==s.vendor() || msg.machineId!==h.id) return;
    if (busy()==="checking") {
      if (msg.type!=="machine.providerCli.planned") return;
      const parsed=MachineProviderCliPlan.safeParse(msg);
      if (!parsed.success || !parsed.data.command.join(" ").trim()) return fail("Invalid update plan.");
      finish("");
      plan.set(parsed.data);
    } else if (msg.type==="machine.providerCli.output") {
      const chunk=MachineProviderCliOutput.safeParse(msg);
      if (chunk.success) output.update(value=>value+chunk.data.text);
    } else if (msg.type==="machine.providerCli.updated") {
      const parsed=MachineProviderCliUpdated.safeParse(msg);
      if (!parsed.success) return fail("Invalid update result.");
      const done=parsed.data;
      if (!output()) output.set(done.output);
      const lines=[label(t.updated).replace("{{ended}}",String(done.ended))];
      if (done.survivors.length) lines.push(t.survivors.replace("{{list}}",done.survivors.map(p=>p.pid).join(", ")));
      if (done.unconfirmed.length) lines.push(label(t.unconfirmed).replace("{{list}}",done.unconfirmed.map(p=>p.pid).join(", ")));
      finish(lines.join("\n"),lines.length===1);
      s.read();
    }
  }));
  function chatName(id:string) {
    const h=s.host();
    const chat=store.sessions().find(c=>c.sessionId===id && c.origin===h?.origin && c.machineId===h?.id);
    return chat?.title || chat?.name || id;
  }
  async function begin() {
    if (enabled()) return send(false);
    const token=key;
    try {
      const opened=await openUrl(PROVIDER_INSTALL_URLS[s.vendor()]);
      if (!closed && token===key && !opened.opened) fail("Could not open the install page.");
    } catch(err) {if (!closed && token===key) fail(String(err));}
  }
  const status=()=>result()?<Text class={ok()?muted:"text-xs text-destructive"} accessibilityLiveRegion="polite">{result()}</Text>:null;
  const heading=()=>label(t.title);
  return <View class="gap-2">
    {s.program()?<Button testID="cli-plan" class={button+" flex-row items-center gap-2 self-start"}
      disabled={s.writing() || !!busy()} onPress={()=>void begin()}>
      <Icon name={busy()?"loader":"refresh"} size={14}/>
      <Text class="text-xs text-foreground">{busy()==="checking"?t.checking:busy()==="updating"?label(t.updating):
        label(s.program()?.path?machine.providers.executable.update:workspace.home.install)}</Text>
    </Button>:null}
    {!command()?status():null}
    {plan()?<Dialog open accessibilityLabel={heading()} backdropClass="bg-black/50"
      class="m-auto w-[520px] max-w-[92%] max-h-[90%] p-5 rounded-xl gap-3 bg-background"
      onOpenChange={e=>{if (!e.open) close();}}>
      <Text class="text-base text-foreground font-semibold">{heading()}</Text>
      <Text class={muted}>{label(t.lead).replace("{{machine}}",()=>{
        const h=s.host();
        return h?store.machineDisplayName(h.id,h.origin):"";
      })}</Text>
      <Text class="text-xs font-mono text-foreground p-2 bg-accent rounded-md">{plan()!.command.join(" ")}</Text>
      {plan()!.sessions?<Text class="text-sm text-foreground">{label(plan()!.sessions===1?t.sessions_one:t.sessions_other)
        .replace("{{count}}",String(plan()!.sessions))}</Text>:null}
      {plan()!.sessionIds.length?<Scroll class="max-h-28" contentClass="gap-1">
        {plan()!.sessionIds.map(id=><Text class={muted}>{chatName(id)}</Text>)}
      </Scroll>:null}
      <Text class={muted}>{label(plan()!.processes.length?t.processes:t.none)}</Text>
      {plan()!.processes.length?<Scroll class="max-h-44" contentClass="gap-1">
        {plan()!.processes.map(process=>{
          const row=describeCliProcess(process,CLI_COMMANDS[s.vendor()]);
          return <View class="flex-row gap-2 p-2 border border-border rounded-md items-center"
            tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{[row.cwd,row.executable].filter(Boolean).join("\n")}</Text></Tooltip>}>
            <Text class="text-xs text-foreground font-medium">{row.name+(row.version?" v"+row.version:"")}</Text>
            <Text class="flex-1 text-xs text-muted-foreground truncate">{row.cwd??t.cwdUnknown}</Text>
            <Text class={muted}>{t.processPid.replace("{{pid}}",String(row.pid))}</Text>
          </View>;
        })}
      </Scroll>:null}
      {plan()!.processes.length?<Text class="text-xs text-warn">{t.warning}</Text>:null}
      <View class="flex-row justify-end gap-2">
        <Button testID="cli-cancel" class={button} onPress={close}><Text class="text-sm text-foreground">{t.cancel}</Text></Button>
        <Button testID="cli-confirm" disabled={!enabled()} class="px-3 py-1.5 bg-primary rounded-md" onPress={()=>send(true)}>
          <Text class="text-sm text-primary-foreground">{t.confirm}</Text>
        </Button>
      </View>
    </Dialog>:null}
    {command()?<Dialog open accessibilityLabel={t.output} backdropClass="bg-black/50"
      class="m-auto w-[520px] max-w-[92%] h-[440px] max-h-[90%] p-5 rounded-xl gap-3 bg-background"
      onOpenChange={e=>{if (!e.open) close();}}>
      <Text class="text-base text-foreground font-semibold">{busy()?label(t.updating):heading()}</Text>
      <Text class={muted}>{command()}</Text>
      <Scroll class="flex-1 rounded-md bg-muted" contentClass="p-3" ref={node=>{scroll=node;}}
        onScroll={e=>{follow=e.contentSize.height-e.offset.y-e.size.height<8;}}>
        <View onLayout={()=>{if(follow) scroll?.scrollToEnd({animated:false});}}>
          <Text class="text-xs font-mono text-foreground">{output() || (busy()?t.waiting:"")}</Text>
        </View>
      </Scroll>
      {status()}
      <Button testID="cli-close" class={button+" self-end"} disabled={!!busy()} onPress={close}>
        <Text class="text-sm text-foreground">{t.close}</Text>
      </Button>
    </Dialog>:null}
  </View>;
}
