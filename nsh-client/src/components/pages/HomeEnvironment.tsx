import { cleanup, Clipboard, computed, effect, keymap, openUrl, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { MachineEnvironmentFixResult, MachineEnvironmentResult, type ConfigEditMsg,
  type EnvironmentIssueMsg, type MachineEnvironmentFixResultMsg } from "../../../../packages/protocol/src/environment";
import { ENVIRONMENT_CHECKS, environmentReadFailure, reportableEnvironmentError, runEnvironmentChecks, type EnvironmentFinding } from "../../../../packages/client/src/components/home/environmentChecks";
import { modelIdentityOf } from "../../../../packages/client/src/components/modelIdentity";
import { withHiddenModels } from "../../../../packages/client/src/components/modelSources";
import { sidebarCatalog } from "../../locale";
import { IdleWorktrees, idleSize } from "./IdleWorktrees";
import type { KaxStore } from "../../store";
import type { VendorName } from "../../types";
import { homeDiagnostics } from "../../homeDiagnostics";
import { Icon } from "../../ui/icons";
import { SECTION_LABEL } from "../../ui/tokens";


const action="self-start rounded-md border border-border px-3 py-1.5 hover:bg-accent";
const small="text-xs text-foreground";
const fill=(s:string,args:Record<string,string>)=>s.replace(/{{(\w+)}}/g,(_,k)=>args[k]??"");
type Hide=Extract<NonNullable<EnvironmentFinding["fix"]>,{kind:"hideModels"}>;

export function HomeEnvironment(props:{store:KaxStore;diagnostics:ReturnType<typeof homeDiagnostics>}) {
  const store=props.store;
  const t=computed(()=>sidebarCatalog(store.settings().locale).workspace.home.checks);
  const reviewing=signal(false);
  function reviewIdle(){
    store.worktrees.list(true);
    reviewing.set(true);
  }
  const machine=()=>store.connectionState()==="connected"?store.daemonInfo()?.machineId:undefined;
  const scope=()=>JSON.stringify([machine(),store.settings().daemonAddress]);
  const issues=signal<EnvironmentIssueMsg[]>([]);
  const readError=signal<string|undefined>(undefined);
  const edit=signal<ConfigEditMsg|null>(null);
  const change=signal<MachineEnvironmentFixResultMsg|null>(null);
  const hidden=signal<{vendor:Hide["vendor"];added:string[]}|null>(null);
  const busy=signal(false);
  const problem=signal("");
  const diagnostics=props.diagnostics;
  const checking=()=>busy() || diagnostics.reading();
  const checks=computed(()=>runEnvironmentChecks({
    ...diagnostics.values(),environment:issues(),
    idleWorktrees:{count:store.worktrees.idle().length,size:idleSize(store.worktrees.idle())||undefined},
    hiddenModels:store.settings().hiddenModels[machine()??""],
    modelIdentity:(v,id)=>modelIdentityOf(v,{id}).identity,
  },ENVIRONMENT_CHECKS));
  const findings=computed(()=>{
    const error=readError();
    return error?[environmentReadFailure(error),...checks()]:checks();
  });
  const count=()=>findings().filter(f=>f.severity!=="info").length;
  type Job={request:string;scope:string;action:"check"|"fix"|"undo";timer:ReturnType<typeof setTimeout>};
  let job:Job|undefined;
  function finish() {
    if(job) clearTimeout(job.timer);
    job=undefined;
    busy.set(false);
  }
  cleanup(()=>{finish();diagnostics.reset();});
  function failure(action:Job["action"],message:string){
    if(action==="check"){
      readError.set(reportableEnvironmentError(message)?message:undefined);
    }else problem.set(message);
  }
  function send(action:Job["action"]) {
    const id=machine();
    if (!id || job) return;
    const proposal=edit();
    const undo=change()?.undo;
    if (action==="fix" && !proposal || action==="undo" && !undo) return;
    problem.set("");
    try {
      const request=store.machineEnvironment(id,action==="check"?{action}:action==="undo"?{action,undo}:
        {action,edit:{action:proposal!.action,target:proposal!.target,path:proposal!.path},expectedBefore:proposal!.before??null});
      const timer=setTimeout(()=>{
        if (job?.request!==request) return;
        finish();
        if(action!=="check") problem.set("No reply. Check the file before trying again.");
      },120000);
      job={request,action,timer,scope:scope()};
      busy.set(true);
    } catch(e) {failure(action,(e instanceof Error?e.message:String(e))||t().message.environmentReadFailed);}
  }
  cleanup(store.watchSetup((_,msg)=>{
    const current=job;
    if (!current || current.scope!==scope() || msg.requestId!==current.request) return;
    if (msg.type==="session.event") {
      const event=msg.event as {kind?:string;data?:{message?:string}};
      if (event?.kind!=="error") return;
      finish();
      failure(current.action,event.data?.message || t().message.environmentReadFailed);
      return;
    }
    if (msg.machineId!==machine()) return;
    if (current.action==="check") {
      const result=MachineEnvironmentResult.safeParse(msg);
      if (!result.success) return;
      finish();
      readError.set(undefined);
      issues.set(result.data.issues);
    } else {
      const result=MachineEnvironmentFixResult.safeParse(msg);
      if (!result.success) return;
      finish();
      edit.set(null);
      change.set(result.data);
      // Keep unrelated diagnostics if the follow-up read times out.
      if (current.action==="fix") issues.update(rows=>rows.filter(row=>
        row.edit?.file!==result.data.file || row.edit.key!==result.data.key));
      send("check");
    }
  }));
  let last:string|undefined;
  effect(()=>{
    const key=scope();
    if (last===key) return;
    last=key;
    untracked(()=>{
      finish();
      reviewing.set(false);
      problem.set("");
      edit.set(null);
      change.set(null);
      hidden.set(null);
      readError.set(undefined);
      issues.set([]);
      diagnostics.reset();
      diagnostics.read();
      send("check");
    });
  });

  function visibility(fix?:Hide) {
    const id=machine();
    const vendor=fix?.vendor??hidden()?.vendor;
    if(!id || !vendor) return;
    const settings=store.settings().hiddenModels;
    const previous=settings[id]?.[vendor]??[];
    const added=fix?[...new Set(fix.models.map(m=>modelIdentityOf(vendor,{id:m}).identity))].filter(m=>!previous.includes(m)):hidden()?.added??[];
    if (!added.length) return;
    store.updateSettings({hiddenModels:withHiddenModels(settings,id,vendor,
      fix?[...previous,...added]:previous.filter(m=>!added.includes(m)))});
    hidden.set(fix?{vendor,added}:null);
  }
  function close() {
    if (!busy()) { edit.set(null);problem.set(""); }
  }
  effect(()=>{
    if (edit()) return keymap.bind("escape",close,{when:"always",forFocus:true});
  });
  function recheck(vendor?:VendorName) {
    if (checking() || edit()) return;
    store.refresh();
    diagnostics.read(vendor);
    send("check");
  }
  function row(f:EnvironmentFinding) {
    const note=signal<string|undefined>(undefined);
    let latest=0;
    async function copy(command:string){
      const id=++latest;
      note.set(undefined);
      let copied=false;
      try {copied=await Clipboard.writeText(command)!=="failed";}catch { /* Show the command. */ }
      if(id===latest)note.set(copied?"copied":"failed");
    }
    async function install(url:string){
      const id=++latest;
      note.set(undefined);
      try {
        if(!(await openUrl(url)).opened && latest===id)note.set(url);
      }catch(e){
        if(latest===id)note.set((e instanceof Error?e.message:String(e))||url);
      }
    }
    const fix=f.fix;
    const count=Number(f.params?.count);
    const message=()=>f.message==="modelsNotServed"?(count===1?t().message.modelsNotServed_one:t().message.modelsNotServed_other):
      t().message[f.message as keyof ReturnType<typeof t>["message"]]??t().message.environmentOther;
    return <View class="flex-row gap-2">
      <Icon name={f.severity==="info"?"info":"warning"} size={14}
        tone={f.severity==="error"?"destructive":f.severity==="info"?"muted":"warn"}/>
      <View class="flex-1 gap-1">
        <Text class={small}>{fill(message(),f.params??{})}</Text>
        {f.detail?<Text class="text-xs text-muted-foreground">{f.detail}</Text>:null}
        {fix?.kind==="reviewIdleWorktrees"?<Button testID="review-idle" class={action} onPress={reviewIdle}>
          <Text class={small}>{t().fix.reviewIdleWorktrees}</Text>
        </Button>:fix?.kind==="editConfig"?<Button class={action} testID={"env-edit-"+f.id.slice("environment:".length)}
          disabled={busy()} onPress={()=>{problem.set("");edit.set(fix.edit);}}>
          <Text class={small}>{fix.edit.action==="disable-mcp"?t().fix.disableMcp:t().fix.removeKey}</Text>
        </Button>:fix?.kind==="hideModels"?<Button class={action} testID="env-hide" onPress={()=>visibility(fix)}>
          <Text class={small}>{fill(count===1?t().fix.hideModels_one:t().fix.hideModels_other,{count:String(count)})}</Text>
        </Button>:fix?.kind==="openProviders"?<Button class={action} onPress={()=>store.openMachineSettings(machine(),"providers","local",fix.vendor)}>
          <Text class={small}>{t().fix.openProviders}</Text>
        </Button>:fix?.kind==="openPluginStore"?<Button class={action} testID="env-plugin-store"
          onPress={()=>{const id=machine();if(id)store.openPluginStore(id);}}>
          <Text class={small}>{t().fix.openPluginStore}</Text>
        </Button>:fix?.kind==="openNode"?<Button class={action} testID="env-node" onPress={()=>store.openMachineSettings(machine(),"node","local")}>
          <Text class={small}>{t().fix.openNode}</Text>
        </Button>:fix?.kind==="retest"?<Button class={action} testID={"env-retest-"+fix.vendor} disabled={checking()} onPress={()=>recheck(fix.vendor)}>
          <Text class={small}>{t().fix.retest}</Text>
        </Button>:fix?.kind==="copyCommand"?<View class="flex-row flex-wrap gap-2 items-center">
          <Button testID={"env-copy-"+fix.vendor} class={action} onPress={()=>void copy(fix.command)}>
            <Text class={small}>{fill(t().fix.copyCommand,{command:fix.command})}</Text>
          </Button>
          {note()==="copied"?<Text class="text-xs text-muted-foreground" accessibilityLiveRegion="polite">{sidebarCatalog(store.settings().locale).workspace.home.copied}</Text>:
            note()==="failed"?<Text class="text-xs text-destructive" role="alert">{fill(t().copyUnavailable,{command:fix.command})}</Text>:null}
        </View>:fix?.kind==="openInstall"?<View class="flex-row flex-wrap gap-2 items-center">
          <Button class={action} onPress={()=>void install(fix.url)}><Text class={small}>{t().fix.openInstall}</Text></Button>
          {note()?<Text class="text-xs text-destructive" role="alert">{note()}</Text>:null}
        </View>:fix?.kind==="redetect"?<Button class={action} testID={"env-redetect-"+f.id} disabled={checking()} onPress={()=>recheck()}>
          <Text class={small}>{t().fix.redetect}</Text>
        </Button>:null}
      </View>
    </View>;
  }
  return <View class="gap-2">
    <View class="flex-row items-center justify-between gap-2">
      <Text class={SECTION_LABEL}>{t().title}</Text>
      <Button testID="home-check-again-btn" disabled={checking()} class={action+" flex-row gap-1 items-center"} onPress={()=>recheck()}>
        <Icon name="refresh" size={12}/><Text class={small}>{checking()?t().checking:t().redetect}</Text>
      </Button>
    </View>
    {machine() && !problem()?<Text class="text-xs text-muted-foreground">
      {count()?fill(count()===1?t().summary_one:t().summary_other,{count:String(count())}):
        diagnostics.pending() || busy()?t().pending:t().allClear}
    </Text>:null}
    {problem() && !edit()?<Text class="text-xs text-destructive">{problem()}</Text>:null}
    {change()?<View class="gap-1">
      <Text class={small}>{fill(change()?.restored==="file"?t().edit.restoredFile:
        change()?.restored==="key"?t().edit.restoredKey:t().edit.changed,{key:change()?.key??"",file:change()?.file??""})}</Text>
      <Text class="text-xs text-muted-foreground">{fill(t().edit.backupAt,{backup:change()?.backup??""})}</Text>
      {change()?.undo?<Button class={action} testID="env-undo" disabled={busy()} onPress={()=>send("undo")}>
        <Text class={small}>{t().edit.undo}</Text></Button>:null}
    </View>:null}
    {hidden()?<View class="flex-row items-center gap-2">
      <Text class={small}>{fill(hidden()?.added.length===1?t().hid_one:t().hid_other,{count:String(hidden()?.added.length)})}</Text>
      <Button class={action} testID="env-unhide" onPress={()=>visibility()}><Text class={small}>{t().edit.undo}</Text></Button>
    </View>:null}
    {findings().map(row)}
    {reviewing()?<IdleWorktrees store={store} close={()=>reviewing.set(false)}/>:null}
    {edit()?<Dialog open onOpenChange={e=>{if(!e.open) close();}} accessibilityLabel={t().edit.title}
      class="m-auto w-[90%] max-w-lg max-h-[90%] bg-background rounded-xl p-5 gap-3" backdropClass="bg-black/50">
      <Text class="text-base text-foreground font-semibold">{t().edit.title}</Text>
      <Text class="text-sm text-muted-foreground">{t().edit.lead}</Text>
      <Scroll class="shrink" contentClass="gap-2">
        {[[t().edit.file,edit()?.file],[t().edit.key,edit()?.key],[t().edit.before,edit()?.before??t().edit.notSet],
          [t().edit.after,edit()?.after??t().edit.removed]].map(([label,value])=>
          <View class="flex-row gap-2">
            <Text class="w-20 text-xs text-muted-foreground">{label}</Text>
            <Text class="flex-1 text-xs text-foreground font-mono">{value}</Text>
          </View>)}
      </Scroll>
      <Text class="text-xs text-muted-foreground">{t().edit.backup}</Text>
      {problem()?<Text class="text-xs text-destructive">{problem()}</Text>:null}
      <View class="flex-row justify-end gap-2">
        <Button testID="env-cancel" class={action} disabled={busy()} onPress={close}><Text class={small}>{t().edit.cancel}</Text></Button>
        <Button testID="env-confirm" class="bg-primary rounded-md px-3 py-1.5" disabled={busy()} onPress={()=>send("fix")}>
          <Text class="text-xs text-primary-foreground">{busy()?t().edit.changing:t().edit.confirm}</Text>
        </Button>
      </View>
    </Dialog>:null}
  </View>;
}
