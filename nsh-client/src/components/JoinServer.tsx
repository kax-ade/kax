import { cleanup, openUrl, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { Input } from "../ui/Input";
import { shellInfo } from "nsh/updater";
import { localizedMessage, signinCatalog } from "../locale";
import { parseServerInvite } from "../../../packages/client/src/relay/invite";
import { probeRelay, type RelayProbe } from "../../../packages/client/src/relay/version";
import { ServerCredentials, ServerLegal } from "./ServerCredentials";
import { withRequestTimeout } from "../../../packages/client/src/relay/timeout";
import { AuthConfigResponse } from "../../../packages/protocol/src/relay";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { ICON_BTN_24 } from "../ui/tokens";
import { PhoneApproval, type ApprovalRequest } from "./PhoneApproval";
import { RecoverDevice } from "./RecoverDevice";

import { RecoveryCode } from "./RecoveryCode";
const label = "text-xs font-medium text-foreground";
const muted = "text-xs text-muted-foreground";
const button = "h-8 px-3 rounded-md bg-primary hover:bg-primary/90 items-center justify-center disabled:opacity-40";
const link = "self-center px-2 py-1 rounded hover:bg-accent";

function explain(t:()=>ReturnType<typeof signinCatalog>["relayStep"], result: Exclude<RelayProbe,{kind:"ok"}>, host:string, version:string) {
  switch (result.kind) {
    case "malformed": return result.detail;
    case "insecure": return t().errorInsecure.replace("{{host}}",host);
    case "not-kax": return t().errorNotKax.replace("{{host}}",host);
    case "unreachable": return t().errorUnreachable.replace("{{host}}",host);
    case "incompatible": return t().errorIncompatible.replace("{{host}}",host)
      .replace("{{version}}",version).replace("{{minimum}}",result.minClientVersion);
  }
}

export function JoinServer(props:{store:KaxStore;close:()=>void;initialRelayUrl?:string;fetchImpl?:typeof fetch;launch?:(url:string)=>Promise<void>}) {
  const copy=()=>signinCatalog(props.store.settings().locale);
  const t=()=>copy().relayStep;
  const d=()=>copy().dialog;
  const official = props.store.officialRelay().trim();
  const initial=props.initialRelayUrl?.trim() || "";
  const custom = signal(!initial && !official);
  const address = signal(initial || official);
  const busy = signal(false);
  const warning = signal("");
  const error=localizedMessage();
  const resolved = signal("");
  const config = signal<AuthConfigResponse | null | undefined>(undefined);
  const entering = signal(false);
  const firstDevice=signal<{accountId:string;recoveryCode:string;displayName:string;relayUrl:string}|null>(null);
  const recovering=signal<{accountId:string;verification:string}|null>(null);
  let discovery:AbortController|undefined;
  const request = signal<ApprovalRequest|null>(null);
  const phone = signal(false);
  const terminal = signal<"denied"|"expired"|null>(null);
  const retryAfter = signal(0);
  const login = props.store.serverLogin;
  const server = (raw:string)=>{
    const invite=parseServerInvite(raw);
    return "problem" in invite ? undefined : new URL(invite.relayUrl);
  };
  const builtIn=server(official)?.origin;
  const offerOfficial=()=>{
    if (!builtIn) return false;
    if (custom() && !resolved()) return true;
    const here=server(resolved() || address())?.origin;
    return here!==builtIn && here!==builtIn.replace(/^http:/,"https:");
  };
  const version = shellInfo().version || "dev";
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function cancel() {
    revision++;
    clearTimeout(timer);
    discovery?.abort();
    entering.set(false);
    if (resolved()) login.cancel();
  }
  cleanup(cancel);

  function reset() {
    cancel();
    phone.set(false);
    request.set(null);
    busy.set(false);
    warning.set("");
    error.set("");
    resolved.set("");
    config.set(undefined);
  }

  async function discover(url:string) {
    discovery?.abort();
    const controller = new AbortController();
    discovery = controller;
    config.set(undefined);
    try {
      const response = await withRequestTimeout(props.fetchImpl ?? fetch)(url+"/auth/config",{
        redirect:"error", signal:controller.signal,
      });
      if (!response.ok && response.status!==404) throw Error();
      const methods = response.status===404
        ? {emailVerificationRequired:true,localLoginEnabled:true,clerkEnabled:false}
        : AuthConfigResponse.parse(await response.json());
      if (!controller.signal.aborted) config.set(methods);
    } catch {
      if (!controller.signal.aborted) config.set(null);
    }
  }

  async function finish(id:number,raw:string) {
    if (id!==revision) return;
    const saved=JSON.parse(raw);
    if (saved.verification) {
      recovering.set(saved);
      busy.set(false);
      login.refresh();
      return;
    }
    if (saved.recoveryCode) {
      firstDevice.set(saved);
      busy.set(false);
      login.refresh();
      return;
    }
    await connect(id,saved.accountId);
  }



  async function connect(id:number,account:string) {
    error.set("");
    try {
      await login.finish(account);
      if (id===revision) props.close();
      return true;
    } catch {
      if (id!==revision) return false;
      busy.set(false);
      error.set(()=>copy().reconnect);
      return false;
    }
  }

  function startSubmission() {
    entering.set(true);
    error.set("");
    const id=++revision;
    return {
      finish: async (account:string)=>{if (id===revision) await finish(id,account);},
      done: ()=>{if (id===revision) entering.set(false);},
    };
  }

  async function launch(url:string) {
    try {
      if (props.launch) await props.launch(url);
      else await openUrl(url);
    } catch { /* The verification address remains available to copy. */ }
  }

  function back() {
    cancel();
    phone.set(false);
    request.set(null);
    busy.set(false);
    error.set("");
  }

  async function begin(byPhone=false) {
    if (busy() || entering() || !resolved()) return;
    const id = ++revision;
    phone.set(byPhone);
    terminal.set(null);
    retryAfter.set(0);
    busy.set(true);
    error.set("");
    const fail = (reason="failed") => {
      if (revision!==id) return;
      login.cancel();
      request.set(null);
      busy.set(false);
      if (byPhone && (reason==="denied" || reason==="expired")) terminal.set(reason);
      error.set(()=>!byPhone ? copy().clerk.failed :
        reason==="denied" ? copy().phone.deniedTitle :
        reason==="expired" ? copy().phone.expiredTitle : copy().clerk.failed);
    };
    const schedule = (details:ApprovalRequest) => {
      const wait = Math.max(details.interval,retryAfter())*1000;
      const remaining = Math.max(0,details.expiresAt-Date.now());
      timer = remaining<=wait ? setTimeout(()=>fail("expired"),remaining) : setTimeout(poll,wait);
    };
    const poll = async () => {
      if (id!==revision) return;
      const details=request()!;
      if (Date.now()>=details.expiresAt) {fail("expired");return;}
      try {
        const result = await login.poll();
        if (id!==revision) return;
        if (result==="pending" || (byPhone && result==="rate-limited")) {
          // The daemon HTTP transport exposes status and body only. Match
          // Tauri's fallback for a response without a Retry-After header.
          retryAfter.set(result==="pending"?0:Math.max(10,details.interval*2));
          schedule(details);
          return;
        }
        if (!result.startsWith("approved:")) {fail(result);return;}
        request.set(null);
        phone.set(false);
        await finish(id,result.slice("approved:".length));
      } catch { fail(); }
    };
    try {
      const raw = await login.begin(resolved());
      if (id!==revision) return;
      const details = JSON.parse(raw);
      request.set(details);
      schedule(details);
      if (!byPhone) void launch(details.verificationUrl);
    } catch { fail(); }
  }

  async function check(accepted = false) {
    if (busy()) return;
    const invite = parseServerInvite(accepted ? warning() : address());
    if ("problem" in invite) { error.set(invite.problem); return; }
    const id = ++revision;
    busy.set(true);
    error.set("");
    const url = invite.relayUrl;
    const host = new URL(url).host;
    try {
      const result = await probeRelay(url,{fetchImpl:props.fetchImpl, clientVersion:version, allowInsecure:accepted});
      if (id !== revision) return;
      warning.set("");
      if (result.kind === "ok") {
        resolved.set(result.url);
        void discover(result.url);
      }
      else if (result.kind === "insecure" && !accepted) warning.set(result.url);
      else error.set(()=>explain(t,result,host,version));
    } catch {
      if (id === revision) error.set(()=>t().errorUnreachable.replace("{{host}}",host));
    } finally {
      if (id === revision) busy.set(false);
    }
  }
  function switchAddress(useCustom:boolean,prefill:string) {
    reset();
    custom.set(useCustom);
    address.set(prefill);
    if (!useCustom) void check();
  }
  if (initial || official) void check();

  return <Dialog open accessibilityLabel={d().aria} backdropClass="bg-black/50"
    onOpenChange={e=>{if (!e.open) props.close();}}
    class="m-auto w-[440px] max-w-[94%] max-h-[90%] bg-background border border-border rounded-xl overflow-hidden">
    <View class="flex-row px-5 py-4 items-center border-b border-divider">
      <Text class="flex-1 text-base text-foreground font-semibold">{recovering()?d().titleRecover:firstDevice()?d().titleShowCode:resolved()?d().titleCredentials:d().titleRelay}</Text>
      <Button testID="join-close" class={ICON_BTN_24} accessibilityLabel={copy().close} onPress={props.close}>
        <Icon name="x" size={14}/>
      </Button>
    </View>
    <Scroll class="shrink" contentClass="gap-4 p-5">
      {recovering()?<>
        <RecoverDevice copy={copy()} accountId={recovering()!.accountId} verification={recovering()!.verification} login={login}
          complete={()=>connect(revision,recovering()!.accountId)}/>
        {error()?<Text role="alert" class="text-xs text-destructive">{error()}</Text>:null}
      </>:firstDevice() ? <>
        <RecoveryCode store={props.store} account={firstDevice()!} code={firstDevice()!.recoveryCode} busy={busy()}
          onSaved={()=>{busy.set(true);error.set("");void connect(revision,firstDevice()!.accountId);}}/>
        {error()?<Text role="alert" class="text-xs text-destructive">{error()}</Text>:null}
      </> : resolved() ? <>
        <Text class={muted}>{copy().credentialsStep.relayLine.replace("{{host}}",new URL(resolved()).host)}</Text>
        {phone() ? <>
          {request() ? <PhoneApproval copy={copy()} request={request()!} retryAfter={retryAfter}/> :
            busy() ? <Text class={muted}>{copy().phone.starting}</Text> : <>
              <Text role="alert" class="text-sm font-medium text-destructive">{error()}</Text>
              {terminal()==="denied"?<Text class={muted}>{copy().phone.deniedBody}</Text>:
                terminal()==="expired"?<Text class={muted}>{copy().phone.expiredBody}</Text>:null}
              <Button testID="phone-retry" class={button} onPress={()=>void begin(true)}>
                <Text class="text-xs text-primary-foreground">{terminal()?copy().phone.newCode:copy().phone.retry}</Text>
              </Button>
            </>}
          <Button testID="phone-back" class={link} onPress={back}><Text class={muted}>{copy().phone.back}</Text></Button>
        </> : <>
        {config()===undefined ? <Text class={muted}>{copy().clerk.checking}</Text> :
          config()===null ? <>
            <Text role="alert" class="text-xs text-destructive">{copy().clerk.unavailable}</Text>
            <Button testID="providers-retry" class={button} onPress={()=>void discover(resolved())}>
              <Text class="text-xs text-primary-foreground">{copy().clerk.retry}</Text>
            </Button>
          </> : null}
        {config()?.clerkEnabled ? <Button testID="join-browser" class={button} disabled={busy() || entering()} onPress={()=>void begin()}>
          <Text class="text-xs text-primary-foreground">{copy().clerk.continue}</Text>
        </Button> : null}
        {config()?.localLoginEnabled && !busy() ? <ServerCredentials copy={copy()}
          login={login} relay={resolved()} official={official} start={startSubmission}/> : null}
        {config() && !config()?.localLoginEnabled ? <ServerLegal copy={copy()} relay={resolved()} official={official} consent={false}/> : null}
        {config() && !busy() && !entering() ? <Button testID="join-phone" class={link} onPress={()=>void begin(true)}>
          <Text class={label}>{copy().phone.trigger}</Text>
        </Button> : null}
        {request() ? <>
          <View selectable><Text class="text-lg font-mono text-center text-foreground">{request()!.userCode}</Text></View>
          <Button class={link} onPress={()=>void launch(request()!.verificationUrl)}>
            <Text class={label}>{copy().clerk.openBrowser}</Text>
          </Button>
          <View selectable><Text class={muted}>{request()!.verificationUrl}</Text></View>
        </> : null}
        {busy() && !entering() ? <Text class={muted}>{copy().clerk.waiting}</Text> : null}
        {error() ? <Text role="alert" class="text-xs text-destructive">{error()}</Text> : null}
        </>}
      </> : <>
        {custom() ? <View class="gap-2">
          <Text class={label}>{t().customLabel}</Text>
          <Input testID="join-address" autoFocus accessibilityLabel={t().urlAria}
            class="h-9 px-3 text-sm text-foreground rounded-md border border-input"
            placeholder={t().urlPlaceholder} value={address()}
            onChange={e=>{if (e.value!==address()) {reset();address.set(e.value);}}}
            onSubmit={()=>void check()}/>
        </View> : busy() && !warning() && !error() ?
          <View class="flex-row gap-2 items-center" accessibilityLiveRegion="polite">
            <View class={"w-2 h-2 rounded-full bg-primary-ink"+(reduceMotion()?"":" animate-pulse")}/>
            <Text class={"flex-1 "+muted}>{t().checkingRelay.replace("{{host}}",()=>server(address())?.host??address())}</Text>
          </View> : null}
        {error() ? <Text role="alert" class="text-xs text-destructive">{error()}</Text> : null}
        {warning() ? <View class="gap-2 border border-warn rounded-md p-3"
          focusable={!custom()} ref={node=>{if (!custom()) node?.focus();}}>
          <Text class="text-sm font-semibold text-warn">{t().insecureTitle}</Text>
          <Text role="alert" class={muted}>{t().insecureBody.replace(/<\/?(host|scheme)>/g,"").replace("{{host}}",new URL(warning()).host)}</Text>
          <Button testID="join-accept-http" class={button} disabled={busy()} onPress={()=>void check(true)}>
            <Text class="text-xs text-primary-foreground">{busy()?t().checking:t().continueAnyway}</Text>
          </Button>
        </View> : null}
        {custom() || error() ? <Button testID="join-check" class={button} disabled={busy() || !address().trim()}
          ref={node=>{if(node && !custom() && error() && !warning()) node.focus();}}
          onPress={()=>{ if (custom() && warning()) {reset();address.set("");} else void check(); }}>
          <Text class="text-xs text-primary-foreground">{busy()?t().checking:!custom()?t().retryCta:warning()?t().differentAddress:t().submitCta}</Text>
        </Button> : null}
      </>}
      {resolved() && !firstDevice() && !recovering() ? <Button testID="join-reset" class={link} onPress={()=>switchAddress(true,resolved())}>
        <Text class={muted}>{d().startAgain}</Text>
      </Button> : null}
      {(builtIn || (!custom() && !resolved())) && !firstDevice() && !recovering() ? <Button testID="join-switch" class={link}
        onPress={()=>offerOfficial()?switchAddress(false,official):switchAddress(true,builtIn?"":address())}>
        <Text class={muted}>{offerOfficial()?d().useOfficialRelay:d().useCustomRelay}</Text>
      </Button> : null}
    </Scroll>
  </Dialog>;
}
