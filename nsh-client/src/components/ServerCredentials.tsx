import { cleanup, effect, keymap, openUrl, signal, Text, View, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import { Input } from "../ui/Input";
import { localizedMessage, type SigninCatalog } from "../locale";
import { legalUrlsFor } from "../../../packages/client/src/platform/legalUrls";
import { isInsecureRelayUrl } from "../../../packages/client/src/relay/version";
import type { KaxStore } from "../store";
import { displayFamily } from "../fonts";

const label="text-xs font-medium text-foreground";
const field="h-9 px-3 text-sm text-foreground rounded-md border border-input";
const muted="text-xs text-muted-foreground";
const alert="text-xs text-destructive";
const button="h-8 px-3 rounded-md bg-primary hover:bg-primary/90 items-center justify-center disabled:opacity-40";
const tab="flex-1 items-center justify-center h-8 rounded-md";
type Origin={copy:SigninCatalog;relay:string;official:string};

export function ServerLegal(props:Origin & {consent:boolean}) {
  const urls=legalUrlsFor(props.relay,props.official);
  const failed=signal("");
  let revision=0;
  cleanup(()=>{revision++;});
  async function visit(url:string) {
    const id=++revision;
    failed.set("");
    try { if ((await openUrl(url)).opened) return; } catch { /* Show a selectable address below. */ }
    if (id===revision) failed.set(url);
  }
  const link=(kind:"terms"|"privacy",text:string)=><Button testID={"join-"+kind}
    onPress={()=>void visit(urls![kind])} onMouseUp={e=>{if (e.button==="middle") void visit(urls![kind]);}}>
    <Text class="text-xs underline text-foreground">{text}</Text>
  </Button>;
  const parts=()=>(props.consent?props.copy.legal.consent:props.copy.legal.footer).split(/<\/?(?:terms|privacy)>/);
  return urls?<View class="gap-1">
    <View class="flex-row flex-wrap items-center gap-1">
      {parts()[0]?<Text class={muted}>{parts()[0]}</Text>:null}
      {link("terms",parts()[1]!)}<Text class={muted}>{parts()[2]}</Text>{link("privacy",parts()[3]!)}
      {parts()[4]?<Text class={muted}>{parts()[4]}</Text>:null}
    </View>
    {failed()?<View selectable><Text role="alert" class={alert}>{props.copy.legal.openFailed.replace("{{url}}",failed())}</Text></View>:null}
  </View>:null;
}

type Check = "loading"|"verified"|"disabled"|"failed"|"stale";

export function ServerCredentials(props:Origin & {
  login:KaxStore["serverLogin"]; start:()=>{done:()=>void;finish:(account:string)=>Promise<void>};
}) {
  const c=()=>props.copy.credentialsStep;
  const register=signal(false);
  const email=signal("");
  const password=signal("");
  const name=signal("");
  const confirm=signal("");
  const left=signal(false);
  const busy=signal(false);
  const problem=localizedMessage();
  const notice=signal<"verify"|"created"|null>(null);
  const proof=signal<Check>("disabled");
  const renewing=signal(false);
  let payload="";
  let expiry:ReturnType<typeof setTimeout>|undefined;
  let revision=0;
  let closed=false;
  function stopProof() {
    revision++;
    renewing.set(false);
    clearTimeout(expiry);
    payload="";
    if (proof()==="loading") props.login.cancelProof();
    proof.set("disabled");
  }
  cleanup(()=>{closed=true;stopProof();});
  async function verify(renew=false) {
    stopProof();
    renewing.set(renew);
    const id=revision;
    proof.set("loading");
    try {
      const raw=await props.login.proof(props.relay);
      if (id!==revision) return;
      const result=JSON.parse(raw);
      if (!result) {proof.set("disabled");return;}
      if (!result.payload) throw Error();
      if (result.expiresAt!==null) {
        const ms=result.expiresAt-Date.now();
        if (ms<=0) {proof.set("stale");return;}
        expiry=setTimeout(()=>{
          if (id===revision) {payload="";proof.set("stale");}
        },Math.min(ms,2147483647));
      }
      payload=result.payload;
      proof.set("verified");
    } catch {if (id===revision) proof.set("failed");}
    finally {if (id===revision) renewing.set(false);}
  }
  function changeMode(create:boolean) {
    if (busy() || (create===register() && !notice())) return;
    problem.set("");
    notice.set(null);
    register.set(create);
    if (create) void verify();
    else stopProof();
  }
  const tabsFocused=signal(false);
  let signInTab:ViewRef|undefined,registerTab:ViewRef|undefined;
  function pickTab(create:boolean) {
    if (busy() || notice()) return;
    changeMode(create);
    (create?registerTab:signInTab)?.focus();
  }
  effect(()=>{
    if (!tabsFocused() || busy() || notice()) return;
    const toggle=()=>pickTab(!register());
    return keymap.bind({left:toggle,right:toggle,home:()=>pickTab(false),end:()=>pickTab(true)},
      {when:"notEditing",forFocus:true});
  });
  const mismatch=()=>!!confirm() && password()!==confirm();
  const short=()=>!!password() && password().length<8 && (left() || !!confirm());
  const lengthHint=()=>(short()?c().passwordTooShort:c().passwordHint).replace("{{minimum}}","8");
  const allowed=()=>!!(!busy() && !notice() && email().trim() && password() &&
    (!register() || (name().trim() && password().length>=8 && confirm()===password() &&
      (proof()==="verified" || proof()==="disabled"))));
  async function submit() {
    if (!allowed()) return;
    busy.set(true);
    const attempt=props.start();
    problem.set("");
    let created=false;
    try {
      if (register()) {
        const result=await props.login.register(props.relay,email().trim(),password(),name().trim(),payload);
        if (closed) return;
        if (result==="stale") {
          void verify(true);
          return;
        }
        stopProof();
        if (result==="verify") {notice.set("verify");return;}
        if (result!=="created") throw Error("Invalid registration response.");
        created=true;
      }
      const account=await props.login.password(props.relay,email().trim(),password());
      if (closed) return;
      password.set("");
      confirm.set("");
      register.set(false);
      created=false;
      await attempt.finish(account);
    } catch (err) {
      if (closed) return;
      problem.set(err instanceof Error?err.message:()=>props.copy.clerk.failed);
      if (created) notice.set("created");
    } finally {
      if (!closed) {busy.set(false);attempt.done();}
    }
  }
  return <View class="gap-2">
    {notice()?<>
      <Text style={{fontFamily:displayFamily()}} class="text-sm font-semibold text-foreground">{notice()==="verify"?c().checkEmailTitle:c().createdTitle}</Text>
      <Text class={muted}>{(notice()==="verify"?c().checkEmailBody.replace(/<\/?addr>/g,""):c().createdBody)
        .replace("{{detail}}",()=>problem()).replace("{{email}}",()=>email().trim())}</Text>
      <Button testID="join-return" class={button} onPress={()=>changeMode(false)}>
        <Text class="text-xs text-primary-foreground">{notice()==="verify"?c().checkEmailCta:c().createdCta}</Text>
      </Button>
    </>:<>
      {isInsecureRelayUrl(props.relay)?<Text class="text-xs text-warn" role="alert">
        {c().cleartextWarning.replace(/<\/?(emph|url)>/g,"").replace("{{relayUrl}}",props.relay)}
      </Text>:null}
      <View class="flex-row gap-1 rounded-md bg-muted p-1" role="tablist" accessibilityLabel={c().tabsAria}
        onFocusIn={()=>tabsFocused.set(true)} onFocusOut={()=>tabsFocused.set(false)}>
        <Button testID="join-signin" role="tab" ref={node=>{signInTab=node;}} focusable={!register()} selected={!register()}
          class={tab+(!register()?" bg-background":"")} disabled={busy()} onPress={()=>pickTab(false)}>
          <Text class={register()?muted:label}>{c().signInTab}</Text>
        </Button>
        <Button testID="join-register" role="tab" ref={node=>{registerTab=node;}} focusable={register()} selected={register()}
          class={tab+(register()?" bg-background":"")} disabled={busy()} onPress={()=>pickTab(true)}>
          <Text class={register()?label:muted}>{c().registerTab}</Text>
        </Button>
      </View>
      <Text class={label}>{c().emailLabel}</Text>
      <Input testID="join-email" class={field} accessibilityLabel={c().emailAria} autoComplete="email"
        disabled={busy()} value={email()} onChange={e=>email.set(e.value)} onSubmit={()=>void submit()}/>
      {register()?<>
        <Text class={label}>{c().displayNameLabel}</Text>
        <Input testID="join-name" class={field} accessibilityLabel={c().displayNameAria} autoComplete="name"
          disabled={busy()} value={name()} onChange={e=>name.set(e.value)} onSubmit={()=>void submit()}/>
      </>:null}
      <Text class={label}>{c().passwordLabel}</Text>
      <Input testID="join-password" class={field} accessibilityLabel={c().passwordAria} masked
        accessibilityDescription={register()?lengthHint():undefined}
        autoComplete={register()?"new-password":"current-password"} onBlur={()=>left.set(true)}
        disabled={busy()} value={password()} onChange={e=>password.set(e.value)} onSubmit={()=>void submit()}/>
      {register()?<>
        <Text class={short()?alert:muted} accessibilityLiveRegion={short()?"polite":"none"}>{lengthHint()}</Text>
        <Text class={label}>{c().confirmLabel}</Text>
        <Input testID="join-confirm" class={field} accessibilityLabel={c().confirmAria} masked autoComplete="new-password"
          accessibilityDescription={mismatch()?c().mismatch:undefined}
          disabled={busy()} value={confirm()} onChange={e=>confirm.set(e.value)} onSubmit={()=>void submit()}/>
        {mismatch()?<Text class={alert} accessibilityLiveRegion="polite">{c().mismatch}</Text>:null}
        {proof()==="stale" || proof()==="failed"?<View class="flex-row items-center gap-2">
          <Text class={alert}>{proof()==="stale"?c().proofStale:c().proofFailed}</Text>
          <Button testID="join-retry-proof" disabled={busy()} class="px-2 py-1 rounded bg-accent" onPress={()=>void verify()}>
            <Text class={label}>{c().proofRetry}</Text>
          </Button>
        </View>:proof()!=="disabled"?<Text class={muted}>{proof()==="verified"?c().proofVerified:c().proofVerifying}</Text>:null}
        <ServerLegal copy={props.copy} relay={props.relay} official={props.official} consent/>
      </>:null}
      {renewing() || problem()?<Text role="alert" class={alert}>{renewing()?c().proofExpiredRetry:problem()}</Text>:null}
      <Button testID="join-submit" class={button} disabled={!allowed()} onPress={()=>void submit()}>
        <Text class="text-xs text-primary-foreground">{busy()?c().busyCta:register()?c().registerCta:c().signInCta}</Text>
      </Button>
      {!register()?<ServerLegal copy={props.copy} relay={props.relay} official={props.official} consent={false}/>:null}
    </>}
  </View>;
}
