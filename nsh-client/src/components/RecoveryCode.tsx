import { cleanup, Clipboard, effect, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { localizedMessage, signinCatalog } from "../locale";
import { formatRecoveryKit } from "../../../packages/client/src/platform/format-recovery-kit";
import type { KaxStore } from "../store";
import { displayFamily } from "../fonts";
import type { RelayAccountSummary } from "../types";
import { Icon } from "../ui/icons";

const text="text-xs text-foreground";
const muted="text-xs text-muted-foreground";
const button="px-3 h-8 justify-center rounded-md border border-input hover:bg-accent disabled:opacity-40";
const primary="px-3 h-8 justify-center rounded-md bg-primary hover:bg-primary/90 disabled:opacity-40";
type Identity={accountId:string;relayUrl:string;displayName:string};

export function RecoveryCode(props:{
  store:KaxStore;account:Identity;code:string;busy?:boolean;onSaved:()=>void;
}) {
  const copy=()=>signinCatalog(props.store.settings().locale);
  const r=()=>copy().recoveryStep;
  const login=props.store.serverLogin;
  const status=localizedMessage();
  const error=localizedMessage();
  const writing=signal(false);
  const disabled=()=>!!props.busy||writing();
  let live=true;
  cleanup(()=>{live=false;});
  async function save(file:boolean){
    if (disabled()) return;
    writing.set(true);
    status.set("");
    error.set("");
    try {
      if (!file) {
        const result=await Clipboard.writeText(props.code);
        if (live && result==="written") status.set(()=>r().copied);
        else if (live) error.set(()=>r().copyFailed);
        return;
      }
      const {relayUrl,displayName}=props.account;
      const savedAt=new Date();
      const kit=formatRecoveryKit({code:props.code,relayUrl,displayName,savedAt});
      const host=new URL(relayUrl).host.replace(/[^A-Za-z0-9.-]/g,"_");
      const saved=await login.saveKit(kit,"kax-recovery-code-"+host+"-"+savedAt.toISOString().slice(0,10)+".txt");
      if (live && saved) status.set(()=>copy().saved);
    } catch {
      if (live) error.set(()=>file?copy().saveFailed:r().copyFailed);
    } finally {
      if (live) writing.set(false);
    }
  }
  function acknowledge(){
    if (disabled()) return;
    try {login.acknowledge(props.account.accountId,props.code);}
    catch {error.set(()=>copy().ackFailed);return;}
    props.onSaved();
  }
  return <View class="p-3 gap-3 border border-border rounded-md">
    <Text style={{fontFamily:displayFamily()}} class="text-sm text-foreground font-semibold">{r().saveTitle}</Text>
    <Text class={muted}>{r().saveBody}</Text>
    <View selectable class="p-3 border border-border rounded-md">
      <Text class="text-lg font-mono text-foreground">{props.code}</Text>
    </View>
    <View class="flex-row flex-wrap gap-2">
      <Button testID={"recovery-copy-"+props.account.accountId} accessibilityLabel={r().copyAria} class={button} disabled={disabled()} onPress={()=>void save(false)}>
        <Text class={text}>{r().copyCta}</Text>
      </Button>
      <Button testID={"recovery-file-"+props.account.accountId} accessibilityLabel={r().saveAria} class={button} disabled={disabled()} onPress={()=>void save(true)}>
        <Text class={text}>{r().saveCta}</Text>
      </Button>
      <Button testID={"recovery-saved-"+props.account.accountId} class={primary} disabled={disabled()} onPress={acknowledge}>
        <Text class="text-xs text-primary-foreground">{r().acknowledgeCta}</Text>
      </Button>
    </View>
    {status()?<Text class={muted} accessibilityLiveRegion="polite">{status()}</Text>:null}
    {error()?<Text role="alert" class="text-xs text-destructive">{error()}</Text>:null}
  </View>;
}

export function RotateCode(props:{store:KaxStore;account:RelayAccountSummary;publicKey:string;unsaved:boolean}){
  const resume=signal(props.unsaved);
  const consent=signal(false);
  const busy=signal(false);
  const code=signal("");
  const problem=signal("");
  const id=()=>props.account.accountId;
  const identity=()=>JSON.stringify([id(),props.account.relayUrl,props.account.userId,props.publicKey,props.unsaved]);
  let seen=identity(), revision=0;
  effect(()=>{
    const next=identity();
    if (seen===next) return;
    seen=next;
    revision++;
    resume.set(props.unsaved);
    consent.set(false);
    busy.set(false);
    problem.set("");
    code.set("");
  });
  cleanup(()=>{revision++;code.set("");});
  async function run(){
    if (busy() || (!resume() && !consent())) return;
    const request=revision;
    const current=()=>request===revision && seen===identity();
    busy.set(true);
    problem.set("");
    try {
      const value=await props.store.serverLogin.rotate(props.account,props.publicKey,resume());
      if (current()) code.set(value);
    } catch(e) {
      if (current()) problem.set(e instanceof Error?e.message:String(e));
    } finally {
      if (current()) busy.set(false);
    }
  }
  return <View class="gap-2">
    {code()?<RecoveryCode store={props.store} account={props.account} code={code()}
      onSaved={()=>{resume.set(false);consent.set(false);code.set("");}}/>:
    consent()?<View class="p-3 border border-border rounded-md gap-2">
      <Text class={text}>This device will seal your existing recovery key under a new code.</Text>
      <Text class={muted}>Your old code stops working immediately. Your other devices and guardians are unaffected — the key itself does not change. The new code is shown once.</Text>
      <View class="gap-1 p-2 border border-destructive rounded-md">
        <View class="flex-row items-center gap-2">
          <Icon name="warning" tone="destructive" size={15}/>
          <Text class="text-foreground text-xs font-medium">This does not help if your old code leaked.</Text>
        </View>
        <Text class={muted}>Because the underlying key is unchanged, anyone who already opened it keeps access to your archives. Use this when you have lost the code, not when it has been exposed.</Text>
      </View>
      <View class="flex-row flex-wrap justify-end gap-2">
        <Button testID={"rotate-cancel-"+id()} class={button} disabled={busy()} onPress={()=>{consent.set(false);problem.set("");}}>
          <Text class={text}>Cancel</Text>
        </Button>
        <Button testID={"rotate-confirm-"+id()} class={primary} accessibilityLabel="Generate a new code" disabled={busy()} onPress={()=>void run()}>
          <Text class="text-primary-foreground text-xs">{busy()?"Generating...":"Generate a new code"}</Text>
        </Button>
      </View>
    </View>:<View class="items-start">
      <Button testID={"rotate-"+id()} class={button} disabled={busy()} onPress={()=>resume()?void run():consent.set(true)}>
        <Text class={text}>{resume()?"Show unsaved recovery code":"Regenerate recovery code"}</Text>
      </Button>
    </View>}
    {problem()?<Text role="alert" class="text-xs text-destructive">{problem()}</Text>:null}
  </View>;
}
