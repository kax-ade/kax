import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Dialog, Menu, MenuItem } from "nsh/base";
import type { KaxStore } from "../store";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS } from "../ui/tokens";

const servers=["","https://zero-staging.alayalab.ai","https://gearzero.ai","https://zero.alayalab.ai","http://127.0.0.1:8082"];
const button="self-start px-3 py-2 rounded-md border border-input hover:bg-accent disabled:opacity-40";
const muted="text-xs text-muted-foreground";
const plugin="kax.gear-zero-assets";
type Decision={id:string;accountId:string;enabled:boolean;retainedEnabled:boolean};
type Status={supported?:boolean;server:string;decisions:Decision[]};
type Review={token:string;server:string;coins:number;accountId:string;expires:number;machine:string};
type Action="status"|"quote"|"confirm"|"disable";

export function AutomaticSpending(props:{store:KaxStore}) {
  const store=props.store;
  const machine=computed(()=>store.daemonInfo()?.machineId);
  const environment=signal("");
  const status=signal<Status|null>(null);
  const review=signal<Review|null>(null);
  const busy=signal(false);
  const problem=signal("");
  let pending:{id:string;machine:string;action:Action;server:string;start:number}|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let disposed=false;
  function reset() {
    clearTimeout(timer);
    pending=undefined;
    review.set(null);
    busy.set(false);
  }
  function fail(message:string) {
    reset();
    status.set(null);
    problem.set(message);
  }
  function send(action:Action,server:string,value="") {
    const host=machine();
    if (!host || disposed || pending) return;
    reset();
    busy.set(true);
    problem.set("");
    try {
      const id=store.spendingSettings(host,action,server,value);
      pending={id,machine:host,action,server,start:Date.now()};
      timer=setTimeout(()=>fail("Settings timed out. Refresh to inspect the decision before trying again."),125000);
    } catch {fail("Local Gear Zero Settings are unavailable.");}
  }
  const off=store.onPluginResult((origin,msg)=>{
    const job=pending;
    if (!job || origin!=="local" || job.machine!==machine() || msg.requestId!==job.id ||
        msg.pluginId!==plugin || msg.contributionId!==plugin+".editor" || msg.instanceId!=="kax-settings-auto-coins" ||
        (msg.type!=="plugin.result" && msg.type!=="plugin.error")) return;
    const ref=msg.context as {machineId?:string;sessionId?:string;workspacePath?:string}|undefined;
    if (ref?.machineId!==job.machine || ref.workspacePath!==undefined || ref.sessionId!==undefined) return;
    reset();
    const answer=msg.result as {ok?:boolean;value?:unknown;error?:{message?:string}}|undefined;
    if (msg.type==="plugin.error" && typeof msg.message==="string") return fail(msg.message);
    if (msg.type!=="plugin.result" || answer?.ok!==true)
      return fail(typeof answer?.error?.message==="string"?answer.error.message:"Gear Zero Settings unavailable. Refresh to check the current decision.");
    if (job.action==="status") {
      const next=answer.value as Status;
      if (next?.supported===false) return status.set({supported:false,server:"",decisions:[]});
      if (typeof next?.server!=="string" || !Array.isArray(next.decisions) ||
          next.decisions.some(d=>typeof d?.id!=="string" || typeof d.accountId!=="string" ||
            typeof d.enabled!=="boolean" || typeof d.retainedEnabled!=="boolean") ||
          !next.server || (job.server && next.server!==job.server))
        return fail("The spending environment changed. Refresh Settings.");
      status.set(next);
    } else if (job.action==="quote") {
      const q=answer.value as Review;
      const expires=job.start+90000;
      if (q?.server!==job.server || typeof q.token!=="string" || !/^[a-f0-9]{32}$/.test(q.token) ||
          typeof q.accountId!=="string" || !q.accountId.trim() || q.accountId.length>256 ||
          !Number.isSafeInteger(q.coins) || q.coins<0 || expires<=Date.now()) return fail("The native Settings review changed. Refresh Settings.");
      review.set({...q,expires,machine:job.machine});
      timer=setTimeout(()=>fail("Review expired. Refresh Settings."),expires-Date.now());
    } else send("status",environment());
  });
  cleanup(()=>{disposed=true;off();reset();});
  effect(()=>{
    const host=machine(), server=environment();
    reset();
    status.set(null);
    if (host) untracked(()=>send("status",server));
  });
  function approve(q:Review) {
    if (review()!==q || q.machine!==machine() || q.server!==status()?.server || Date.now()>=q.expires) return;
    send("confirm",q.server,q.token);
  }
  return <View class="mt-3 pt-4 border-t border-border gap-3">
    <Text class="font-medium text-sm text-foreground">Gear Zero automatic spending</Text>
    {status()?.supported===false?<Text class={muted}>Automatic spending is available on the local macOS or Windows desktop.</Text>:<>
      <Text class={muted}>Off by default. Allow chats, builds, Toolbox and game ideas on this machine to spend Gear Zero coins without a total coin limit. Your real account balance and agent tool approvals still apply.</Text>
      <Text class={muted}>This choice applies to the current login and survives restarts. Disabling stops new spending; admitted requests may still charge.</Text>
      <Text class="text-xs text-foreground">Spending environment</Text>
      <Menu popupClass={MENU_POPUP_CLASS} trigger={<Button testID="spending-environment" disabled={busy() || !!review()} class={button}>
        <Text class="text-sm text-foreground">{environment() || "Configured environment"}</Text>
      </Button>}>
        {servers.map((url,i)=><MenuItem testID={"spending-server-"+i} class={MENU_ITEM_CLASS} onSelect={()=>environment.set(url)}>
          <Text class="text-xs text-popover-foreground">{url || "Configured environment"}</Text>
        </MenuItem>)}
      </Menu>
      {status()?<Text class={muted}>{"Environment: "+status()!.server}</Text>:null}
      {status()?.decisions.map(d=><View class="gap-2">
        <Text class="text-xs text-foreground">{d.accountId+": "+(d.enabled?"Enabled — no total coin limit":d.retainedEnabled?"Paused for this login":"Off")}</Text>
        {d.retainedEnabled?<Button testID={"spending-disable-"+d.id} disabled={busy()} class={button}
          onPress={()=>{const row=status();if(row?.decisions.includes(d))send("disable",row.server,d.id);}}>
          <Text class="text-xs text-foreground">{"Disable automatic spending for "+d.accountId}</Text>
        </Button>:null}
      </View>)}
      <Button testID="spending-review" disabled={busy() || !status()} class={button} onPress={()=>{if(status())send("quote",status()!.server);}}>
        <Text class="text-xs text-foreground">Review unlimited automatic spending</Text>
      </Button>
      <Button disabled={busy()} class={button} onPress={()=>send("status",environment())}>
        <Text class="text-xs text-foreground">Refresh spending settings</Text>
      </Button>
      {busy()?<Text class={muted}>Waiting for native Settings review…</Text>:null}
      {problem()?<Text role="alert" class="text-xs text-destructive">{problem()}</Text>:null}
      <Text class={muted}>Connect Gear Zero in Asset Library first. Library purchases keep their separate review.</Text>
    </>}
    {(() => {
      const q=review();
      if(!q) return null;
      return <Dialog open accessibilityLabel="Enable unlimited Gear Zero spending?" backdropClass="bg-black/50"
        class="m-auto w-[500px] max-w-[95%] max-h-[90%] bg-background border border-border rounded-xl p-5 gap-3"
        onOpenChange={e=>{if(!e.open && review()===q)reset();}}>
        <Text class="text-base font-semibold text-foreground">Enable unlimited Gear Zero spending?</Text>
        <Scroll class="shrink max-h-72"><View class="gap-2">
          <Text class={muted}>{"Gear Zero Assets · "+plugin}</Text>
          <Text class="text-sm text-foreground">{"Machine: "+q.machine+"\nAccount: "+q.accountId+"\nEnvironment: "+q.server+"\nBalance read: "+q.coins+" coins"}</Text>
          <Text class="text-sm text-foreground">Chats, native builds, Toolbox and game ideas on this machine may spend from this account with NO TOTAL COIN LIMIT, without another coin review. Balance, holds and agent tool approvals still apply.</Text>
          <Text class={muted}>This stays enabled for this login across restarts until disabled here. Admitted requests may still charge. Finite budgets remain separate. This does not buy coins or submit a generation.</Text>
        </View></Scroll>
        <View class="flex-row flex-wrap gap-2 justify-end">
          <Button testID="spending-cancel" class={button} onPress={reset}><Text class="text-sm text-foreground">Don't allow</Text></Button>
          <Button testID="spending-approve" class={button} onPress={()=>approve(q)}><Text class="text-sm text-foreground">Enable unlimited spending</Text></Button>
        </View>
      </Dialog>;
    })()}
  </View>;
}
