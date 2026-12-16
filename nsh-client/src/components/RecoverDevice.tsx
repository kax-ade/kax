import { cleanup, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Input } from "../ui/Input";
import { localizedMessage, type SigninCatalog } from "../locale";
import { countRecoveryKeyLabels, parseRecoveryKeyFile } from "../../../packages/client/src/relay/recovery-key-file";
import type { KaxStore } from "../store";
import { displayFamily } from "../fonts";

const panel="gap-3 rounded-md border border-border p-4";
const label="text-sm text-foreground font-semibold";
const detail="text-xs text-muted-foreground";
const primary="h-8 items-center justify-center rounded-md px-3 bg-primary hover:bg-primary/90 disabled:opacity-40";
const secondary="h-8 items-center justify-center rounded-md px-3 border border-border hover:bg-accent";
const field="border border-input rounded-md text-xs font-mono text-foreground px-3";

export function RecoverDevice(props:{
  copy:SigninCatalog;accountId:string;verification:string;login:KaxStore["serverLogin"];complete:()=>Promise<boolean>;
}) {
  const mode=signal<"key"|"code"|null>(null);
  const code=signal("");
  const key=signal("");
  const busy=signal(false);
  const problem=localizedMessage();
  const network=localizedMessage();
  const retry=signal(false);
  let timer:ReturnType<typeof setTimeout>|undefined;
  let revision=0;
  let closed=false;
  function stop() {
    revision++;
    clearTimeout(timer);
  }
  cleanup(()=>{closed=true;stop();props.login.cancel();});
  async function finish(skipping=false) {
    if (closed) return;
    stop();
    props.login.cancel();
    busy.set(true);
    key.set("");code.set("");
    try {
      if (await props.complete()) return;
    } catch { /* Offer another connection attempt without re-entering the key. */ }
    finally {if (!closed) busy.set(false);}
    if (closed) return;
    if (skipping) schedule();
    else retry.set(true);
  }
  function schedule() {
    if (!closed) timer=setTimeout(()=>void poll(),4000);
  }
  async function poll() {
    const id=revision;
    if (closed || busy()) return;
    try {
      const approved=await props.login.recover(props.accountId,"approval","");
      if (closed || revision!==id) return;
      network.set("");
      if (approved) {await finish();return;}
    } catch (err) {
      if (closed || revision!==id) return;
      network.set(err instanceof Error?err.message:()=>props.copy.approvalFailed);
    }
    schedule();
  }
  void poll();

  function select(kind:"key"|"code") {
    mode.set(kind);
    problem.set("");
  }
  const value=()=> (mode()==="key"?key():code()).trim();
  async function submit() {
    const kind=mode();
    if (!kind || busy() || !value()) return;
    let input=value();
    if (kind==="key") {
      const parsed=parseRecoveryKeyFile(input);
      if (!parsed) {
        const ambiguous=countRecoveryKeyLabels(input)>1;
        problem.set(()=>ambiguous?props.copy.recoveryStep.severalKeys:props.copy.recoveryStep.noKeyFound);
        return;
      }
      input=parsed.secretKey;
    }
    stop();
    const id=revision;
    busy.set(true);
    problem.set("");
    try {
      const success=await props.login.recover(props.accountId,kind,input);
      if (closed || revision!==id) return;
      if (success) {await finish();return;}
      problem.set(()=>kind==="code"?props.copy.recoveryStep.incorrectCode:props.copy.recoveryStep.wrongKey);
    } catch (err) {
      if (!closed && id===revision) problem.set(err instanceof Error?err.message:()=>props.copy.recoverFailed);
    } finally {
      if (!closed && id===revision) {busy.set(false);schedule();}
    }
  }

  return <View class="gap-3">
    {retry()?<Button testID="recover-retry" class={primary} disabled={busy()} onPress={()=>void finish()}>
      <Text class="text-xs text-primary-foreground">{props.copy.retry}</Text>
    </Button>:<>
    <View class={panel}>
      <Text style={{fontFamily:displayFamily()}} class={label}>{props.copy.awaitApproval.title}</Text>
      <Text class={detail}>{props.copy.awaitApproval.body}</Text>
      <Text class={detail}>{props.copy.awaitApproval.codeLabel}</Text>
      <Text class="font-mono text-lg text-foreground">{props.verification}</Text>
      <Text class={detail}>{props.copy.awaitApproval.waiting}</Text>
      {network()?<Text class="text-xs text-warn" role="alert">{network()}</Text>:null}
    </View>
    <View class={panel}>
      <Text style={{fontFamily:displayFamily()}} class={label}>{props.copy.recoveryStep.recoverTitle}</Text>
      <Text class={detail}>{props.copy.recoveryStep.recoverBody}</Text>
      {mode()?<>
        <Text class={label}>{mode()==="key"?props.copy.recoveryStep.keyLabel:props.copy.recoveryStep.codeLabel}</Text>
        {mode()==="key"?<Input testID="recover-input" accessibilityLabel={props.copy.recoveryStep.keyAria} class={field+" h-24 py-2"}
          multiline disabled={busy()} autoComplete="off" value={key()} placeholder={props.copy.recoveryStep.keyPlaceholder}
          onChange={e=>key.set(e.value)}/>:
          <Input testID="recover-input" accessibilityLabel={props.copy.recoveryStep.codeAria} class={field+" h-9"}
            disabled={busy()} autoComplete="one-time-code" value={code()} placeholder="ABCD-EFGH-JKLM-NPQR"
            onChange={e=>code.set(e.value.toUpperCase())} onSubmit={()=>void submit()}/>}
        {problem()?<Text role="alert" class="text-xs text-destructive">{problem()}</Text>:null}
        <Button testID="recover-switch" class="self-start py-1" disabled={busy()} onPress={()=>select(mode()==="key"?"code":"key")}>
          <Text class="text-xs text-foreground underline">{mode()==="key"?props.copy.recoveryStep.useCodeCta:props.copy.recoveryStep.useKeyCta}</Text>
        </Button>
        <Button testID="recover-submit" class={primary} disabled={busy() || !value()} onPress={()=>void submit()}>
          <Text class="text-xs text-primary-foreground">{busy()?props.copy.recoveryStep.recoveringCta:props.copy.recoveryStep.recoverCta}</Text>
        </Button>
      </>:<>
        <Button testID="recover-code" class={primary} disabled={busy()} onPress={()=>select("code")}>
          <Text class="text-xs text-primary-foreground">{props.copy.recoveryStep.recoverStartCta}</Text>
        </Button>
        <Button testID="recover-key" class={secondary} disabled={busy()} onPress={()=>select("key")}>
          <Text class="text-xs text-foreground">{props.copy.recoveryStep.useKeyCta}</Text>
        </Button>
      </>}
      <Button testID="recover-skip" class={secondary} disabled={busy()} onPress={()=>void finish(true)}>
        <Text class="text-xs text-foreground">{props.copy.recoveryStep.skipCta}</Text>
      </Button>
      <Text class={detail}>{props.copy.recoveryStep.skipCost}</Text>
    </View>
    </>}
  </View>;
}
