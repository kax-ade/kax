import { cleanup, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Input } from "../ui/Input";
import { signin } from "../../../packages/client/src/i18n/catalogs/en/signin";
import { countRecoveryKeyLabels, parseRecoveryKeyFile } from "../../../packages/client/src/relay/recovery-key-file";
import type { KaxStore } from "../store";

const approve=signin.awaitApproval;
const t=signin.recoveryStep;
const panel="gap-3 rounded-md border border-border p-4";
const label="text-sm text-foreground font-semibold";
const detail="text-xs text-muted-foreground";
const primary="h-8 items-center justify-center rounded-md px-3 bg-primary hover:bg-primary/90 disabled:opacity-40";
const secondary="h-8 items-center justify-center rounded-md px-3 border border-border hover:bg-accent";
const field="border border-input rounded-md text-xs font-mono text-foreground px-3";

export function RecoverDevice(props:{
  accountId:string;verification:string;login:KaxStore["serverLogin"];complete:()=>Promise<boolean>;
}) {
  const mode=signal<"key"|"code"|null>(null);
  const code=signal("");
  const key=signal("");
  const busy=signal(false);
  const problem=signal("");
  const network=signal("");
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
      network.set(err instanceof Error?err.message:"Could not check for approval.");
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
        problem.set(countRecoveryKeyLabels(input)>1?t.severalKeys:t.noKeyFound);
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
      problem.set(kind==="code"?t.incorrectCode:t.wrongKey);
    } catch (err) {
      if (!closed && id===revision) problem.set(err instanceof Error?err.message:"Could not recover this device.");
    } finally {
      if (!closed && id===revision) {busy.set(false);schedule();}
    }
  }

  return <View class="gap-3">
    {retry()?<Button testID="recover-retry" class={primary} disabled={busy()} onPress={()=>void finish()}>
      <Text class="text-xs text-primary-foreground">Retry connection</Text>
    </Button>:<>
    <View class={panel}>
      <Text class={label}>{approve.title}</Text>
      <Text class={detail}>{approve.body}</Text>
      <Text class={detail}>{approve.codeLabel}</Text>
      <Text class="font-mono text-lg text-foreground">{props.verification}</Text>
      <Text class={detail}>{approve.waiting}</Text>
      {network()?<Text class="text-xs text-warn" role="alert">{network()}</Text>:null}
    </View>
    <View class={panel}>
      <Text class={label}>{t.recoverTitle}</Text>
      <Text class={detail}>{t.recoverBody}</Text>
      {mode()?<>
        <Text class={label}>{mode()==="key"?t.keyLabel:t.codeLabel}</Text>
        {mode()==="key"?<Input testID="recover-input" accessibilityLabel={t.keyAria} class={field+" h-24 py-2"}
          multiline disabled={busy()} autoComplete="off" value={key()} placeholder={t.keyPlaceholder}
          onChange={e=>key.set(e.value)}/>:
          <Input testID="recover-input" accessibilityLabel={t.codeAria} class={field+" h-9"}
            disabled={busy()} autoComplete="one-time-code" value={code()} placeholder="ABCD-EFGH-JKLM-NPQR"
            onChange={e=>code.set(e.value.toUpperCase())} onSubmit={()=>void submit()}/>}
        {problem()?<Text role="alert" class="text-xs text-destructive">{problem()}</Text>:null}
        <Button testID="recover-switch" class="self-start py-1" disabled={busy()} onPress={()=>select(mode()==="key"?"code":"key")}>
          <Text class="text-xs text-foreground underline">{mode()==="key"?t.useCodeCta:t.useKeyCta}</Text>
        </Button>
        <Button testID="recover-submit" class={primary} disabled={busy() || !value()} onPress={()=>void submit()}>
          <Text class="text-xs text-primary-foreground">{busy()?t.recoveringCta:t.recoverCta}</Text>
        </Button>
      </>:<>
        <Button testID="recover-code" class={primary} disabled={busy()} onPress={()=>select("code")}>
          <Text class="text-xs text-primary-foreground">{t.recoverStartCta}</Text>
        </Button>
        <Button testID="recover-key" class={secondary} disabled={busy()} onPress={()=>select("key")}>
          <Text class="text-xs text-foreground">{t.useKeyCta}</Text>
        </Button>
      </>}
      <Button testID="recover-skip" class={secondary} disabled={busy()} onPress={()=>void finish(true)}>
        <Text class="text-xs text-foreground">{t.skipCta}</Text>
      </Button>
      <Text class={detail}>{t.skipCost}</Text>
    </View>
    </>}
  </View>;
}
