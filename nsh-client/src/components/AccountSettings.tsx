import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Input } from "../ui/Input";
import { AccountPicture, Face } from "./AccountPicture";
import { AutomaticSpending } from "./AutomaticSpending";
import { settings } from "../../../packages/client/src/i18n/catalogs/en/settings";
import type { KaxStore } from "../store";
import type { RelayAccountSummary } from "../types";
import { JoinServer } from "./JoinServer";
import { AccountExport } from "./AccountExports";
import { DeleteAccount } from "./DeleteAccount";
import { RecoveryCode, RotateCode } from "./RecoveryCode";
import { ApproveSignIn, signedIn } from "./ApproveSignIn";
import { signinCatalog } from "../locale";

const t=settings.deviceApprovals;
const muted="text-xs text-muted-foreground";
const button="px-3 h-8 justify-center rounded-md border border-input hover:bg-accent disabled:opacity-40";
type Device={id:string;name:string|null;digits:string;review:string};
type Listing={state:"configured"|"different"|"unset"|"missing";secure:boolean;devices:Device[];publicKey?:string;canRotate?:boolean;unsaved?:boolean;codeUnavailable?:boolean};
const status={
  configured:"configured",different:"configured, with a different key",
  unset:"never set up",missing:"configured, but not on this device",
};

function Recovery(props:{store:KaxStore;account:RelayAccountSummary}) {
  const {store,account}=props;
  const listing=signal<Listing|null>(null);
  const busy=signal("");
  const problem=signal("");
  const approved=signal(false);
  const consent=signal(false);
  const reset=signal<{code:string;report?:{revokedDevices:number;deregisteredMachines:number;tombstonedArchives:number}}|null>(null);
  let live=true, loading=false;
  cleanup(()=>{live=false; reset.set(null);});
  const current=()=>live && store.settingsOpen() && store.settingsSection()==="account" &&
    signedIn(store,account);

  async function load(){
    if (!current() || busy() || loading) return;
    loading=true;
    problem.set("");
    consent.set(false);
    listing.set(null);
    approved.set(false);
    try {
      const data=await store.accountRecovery(account,null);
      if (current()) listing.set(JSON.parse(data));
    } catch(e) {
      if (current()) problem.set(e instanceof Error?e.message:String(e));
    } finally {
      loading=false;
    }
  }
  async function replaceIdentity(){
    const key=listing()?.publicKey;
    if (!key || !consent() || !current() || busy() || reset()) return;
    busy.set("reset");
    problem.set("");
    try {
      const result=await store.resetRecoveryIdentity(account,key);
      if (current()) {
        reset.set(JSON.parse(result));
        consent.set(false);
      }
    } catch(err) {
      if(current()) problem.set(err instanceof Error?err.message:String(err));
    } finally { if(live) busy.set(""); }
  }
  const summary=()=>{
    const r=reset()?.report;
    return r?"Revoked "+r.revokedDevices+" other device(s), de-registered "+r.deregisteredMachines+" machine(s), and tombstoned "+
      r.tombstonedArchives+" archive(s) as encrypted with a key that no longer exists.":"The server confirmed the new key but did not return the counts.";
  };
  async function approve(device:Device){
    const view=listing();
    if (!view?.devices.includes(device) || !current() || busy()) return;
    busy.set(device.id);
    problem.set("");
    try {
      await store.accountRecovery(account,device.review);
      if (!current()) return;
      approved.set(true);
      listing.set({...view,devices:view.devices.filter(d=>d!==device)});
    } catch(e) {
      if (current()) problem.set(e instanceof Error?e.message:String(e));
    } finally {
      if (current()) busy.set("");
    }
  }
  void load();
  return <View class="gap-2">
    {reset()?<View class="gap-2">
      <Text class="text-xs text-foreground font-medium">Recovery identity reset.</Text>
      <Text class={muted}>{summary()}</Text>
      <RecoveryCode store={store} account={account} code={reset()!.code} onSaved={()=>{reset.set(null);void load();}}/>
    </View>:listing() ? <View class="gap-2">
      <Text class={muted}>Recovery code: {status[listing()!.state]}</Text>
      {listing()!.secure ? <View class="gap-1">
        <Text class="text-xs font-medium text-foreground">{settings.secureMode.heading}</Text>
        <Text class={muted}>{settings.secureMode.body} {settings.secureMode.recovery}</Text>
      </View> : null}
      {consent()?<View class="p-3 gap-2 rounded-md border border-destructive">
        <Text role="alert" class="text-xs text-destructive">Resetting your recovery identity cannot recover lost encrypted archives. Existing encrypted archives will become permanently unreadable. All other devices will be revoked, and enrolled machines will need to be re-enrolled. Check backups and other devices first.</Text>
        <View class="flex-row flex-wrap gap-2">
          <Button testID={"reset-cancel-"+account.accountId} class={button} disabled={!!busy()} onPress={()=>{consent.set(false);problem.set("");}}>
            <Text class="text-xs text-foreground">Cancel</Text>
          </Button>
          <Button testID={"reset-confirm-"+account.accountId} class={button} disabled={!!busy()} accessibilityLabel="Confirm recovery identity reset" onPress={()=>void replaceIdentity()}>
            <Text class="text-xs text-destructive">{busy()?"Resetting...":"Reset recovery identity"}</Text>
          </Button>
        </View>
      </View>:null}
      {listing()!.codeUnavailable?<Text role="alert" class="text-xs text-destructive">Could not check for an unsaved code. Reopen Account to try again.</Text>:null}
      {!consent() && listing()!.state==="configured" ? <View class="gap-2">
        {listing()!.canRotate && listing()!.publicKey?<RotateCode store={store} account={account}
          publicKey={listing()!.publicKey!} unsaved={!!listing()!.unsaved}/>:null}
        {listing()!.publicKey?<AccountExport store={store} account={account} publicKey={listing()!.publicKey}/>:null}
        <Text class="text-foreground text-xs font-medium">{t.heading}</Text>
        {!listing()!.devices.length ? <Text class={muted}>{approved()?t.noneLeft:t.none}</Text> :
          <Text class="text-xs text-foreground">{t.compare}</Text>}
        {listing()!.devices.map(d=><View class="p-2 gap-3 flex-row items-center border border-border rounded-md">
          <View class="flex-1 min-w-0">
            <Text class="text-foreground text-xs truncate">{d.name||t.unnamed}</Text>
            <Text class="text-foreground font-mono text-sm">{d.digits}</Text>
          </View>
          <Button testID={"approve-"+account.accountId+"-"+d.id} accessibilityLabel={t.approveAria} class={button}
            disabled={!!busy()} onPress={()=>void approve(d)}>
            <Text class="text-xs text-foreground">{busy()===d.id?t.approvingCta:t.approveCta}</Text>
          </Button>
        </View>)}
      </View>:null}
      {!consent() && listing()!.state!=="unset" && listing()!.publicKey ? <View class="items-start">
        <Button class={button} testID={"reset-identity-"+account.accountId} disabled={!!busy()} onPress={()=>{consent.set(true);problem.set("");}}>
          <Text class="text-xs text-foreground">Reset recovery identity</Text>
        </Button>
      </View>:null}
    </View> : !problem()?<Text class={muted}>{t.loading}</Text>:null}
    {problem()?<View class="items-start gap-2">
      <Text class="text-xs text-destructive">{listing()?problem():t.unreachable.replace("{{detail}}",()=>problem())}</Text>
      <Button testID={"recovery-retry-"+account.accountId} class={button} onPress={()=>void load()}>
        <Text class="text-xs text-foreground">{listing()?"Refresh":t.retry}</Text>
      </Button>
    </View>:null}
  </View>;
}

function LocalProfile(props:{store:KaxStore}) {
  const t=settings.localProfile;
  const saved=()=>props.store.settings().localDisplayName;
  const draft=signal(saved());
  const problem=()=>draft().trim()===saved()?props.store.localNameProblem():"";
  let seen=saved();
  effect(()=>{
    const name=saved();
    if (name===seen) return;
    seen=name;
    draft.set(name);
  });
  const disabled=()=>!draft().trim() || (draft().trim()===saved() && !problem());
  function save(){
    if (disabled()) return;
    props.store.setLocalName(draft());
  }
  return <View class="gap-3 pb-4 border-b border-border">
    <Text class="text-sm font-medium text-foreground">{t.heading}</Text>
    <View class="flex-row gap-3 items-center">
      <Face name={saved()} id="local-nsh" size={32}/>
      <View class="flex-1 gap-2">
        <Text class="text-xs font-medium text-foreground">{t.displayName}</Text>
        <View class="flex-row items-center gap-2 flex-wrap">
          <Input testID="local-display-name" class="h-8 flex-1 min-w-32 px-3 border border-input rounded-md text-sm text-foreground"
            accessibilityLabel={t.displayName} autoComplete="nickname" value={draft()}
            onChange={e=>draft.set(e.value)} onSubmit={save}/>
          <Button testID="local-name-save" disabled={disabled()} class={button} onPress={save}>
            <Text class="text-foreground text-xs">{t.save}</Text>
          </Button>
        </View>
        {problem()?<Text role="alert" class="text-xs text-destructive">{problem()}</Text>:null}
      </View>
    </View>
  </View>;
}

export function AccountSettings(props:{store:KaxStore}) {
  const store=props.store;
  // A language or theme update must not dismiss an in-progress account review.
  const remote=computed(()=>store.settings().remoteFeaturesExperiment);
  return <View class="gap-3">
    <LocalProfile store={store}/>
    {remote()?<ServerAccounts store={store}/>:null}
    {store.spendingAvailable()?<AutomaticSpending store={store}/>:null}
  </View>;
}

function ServerAccounts(props:{store:KaxStore}) {
  const store=props.store;
  const joining=signal<string|null>(null);
  const approving=signal<RelayAccountSummary|null>(null);
  const notice=signal("");
  effect(()=>{
    const account=approving();
    if (account && !signedIn(store,account)) approving.set(null);
  });
  return <>
    {notice()?<Text role="alert" class={muted}>{notice()}</Text>:null}
    {store.relayAccounts().map(account=>
      <View class="p-3.5 rounded-md bg-card border border-border gap-3">
        <View class="flex-row items-center gap-3">
          <View class="flex-1 gap-0.5">
            <Text class="text-foreground text-xs font-semibold">{account.displayName||account.accountId}</Text>
            <Text class={muted}>{account.relayUrl}</Text>
          </View>
          <Button class={button} disabled={store.relayBusy()} onPress={()=>{
            if (account.signedOut || !account.hasSecretKey) joining.set(account.relayUrl);
            else void store.connectRelay(account.accountId);
          }}>
            <Text class="text-foreground text-xs">{account.signedOut || !account.hasSecretKey?"Sign in":"Connect"}</Text>
          </Button>
        </View>
        <AccountPicture store={store} account={account}/>
        {!account.signedOut?<View class="items-start">
          <Button class={button} testID={"signin-request-"+account.accountId} onPress={()=>approving.set(account)}>
            <Text class="text-foreground text-xs">{signinCatalog(store.settings().locale).approve.trigger}</Text>
          </Button>
        </View>:null}
        {account.signedOut?<Text class={muted}>{t.signedOut}</Text>:<Recovery store={store} account={account}/>}
        {!account.signedOut?<AccountExport store={store} account={account}/>:null}
        {!account.signedOut && account.hasSecretKey?<DeleteAccount store={store} account={account} deleted={value=>notice.set(value)}/>:null}
      </View>
    )}
    {!store.relayAccounts().length?<Text class={muted}>No enrolled accounts</Text>:null}
    <View class="items-start">
      <Button class={button} onPress={()=>joining.set("")}>
        <Text class="text-xs text-foreground">Join server</Text>
      </Button>
    </View>
    {joining()!==null?<JoinServer store={store} initialRelayUrl={joining()!} close={()=>joining.set(null)}/>:null}
    {approving() ?
      <ApproveSignIn store={store} account={approving()!} close={()=>approving.set(null)}/>:null}
  </>;
}
