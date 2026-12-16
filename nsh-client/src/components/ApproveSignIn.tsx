import { cleanup, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { Input } from "../ui/Input";
import { localizedMessage, signinCatalog } from "../locale";
import { formatUserCode, parsePhoneApprovalInput } from "../../../packages/client/src/relay/approval-input";
import type { KaxStore } from "../store";
import type { RelayAccountSummary } from "../types";
import { Icon } from "../ui/icons";
import { ICON_BTN_24 } from "../ui/tokens";

const muted="text-xs text-muted-foreground";
const label="text-sm text-foreground font-medium";
const button="px-3 h-8 justify-center rounded-md border border-input hover:bg-accent disabled:opacity-40";
const primary="px-3 h-8 justify-center rounded-md bg-primary hover:bg-primary/90 disabled:opacity-40";
type Request={review:string;digits:string|null;details:{
  deviceKind:"desktop"|"web"|"cli"|"mobile";requestedFrom:string|null;userAgent:string|null;
}};
type Decision="approve"|"deny";

export function signedIn(store:KaxStore,account:RelayAccountSummary) {
  return store.relayAccounts().some(a=>a.accountId===account.accountId && a.userId===account.userId &&
    a.relayUrl===account.relayUrl && !a.signedOut);
}

function host(url:string) {
  try { return new URL(url).host; } catch { return url; }
}

export function ApproveSignIn(props:{store:KaxStore;account:RelayAccountSummary;close:()=>void}) {
  const {store,account}=props;
  const copy=()=>signinCatalog(store.settings().locale);
  const t=()=>copy().approve;
  const kinds=()=>({desktop:t().kindDesktop,web:t().kindWeb,cli:t().kindCli,mobile:t().kindMobile});
  const input=signal("");
  const error=localizedMessage();
  const busy=signal("");
  const review=signal<(Request&{code:string})|null>(null);
  const done=signal<Decision|null>(null);
  let live=true;
  cleanup(()=>{live=false;});
  const current=()=>live && store.settingsOpen() && store.settingsSection()==="account" &&
    signedIn(store,account);
  async function send(decision?:Decision) {
    if (busy() || !current() || done()) return;
    const request=review();
    if (!!decision!==!!request) return;
    const parsed=parsePhoneApprovalInput(request?.code??input(),account.relayUrl);
    if (!parsed.ok) {
      error.set(()=>parsed.reason==="wrong-relay" ? t().errorWrongRelay.replace("{{foundHost}}",parsed.foundHost)
        .replace("{{expectedHost}}",parsed.expectedHost) : parsed.reason==="empty"?t().errorEmpty:t().errorInvalid);
      return;
    }
    const code=parsed.userCode;
    busy.set(decision??"inspect");
    error.set("");
    try {
      const raw=await store.signInRequest(account,JSON.stringify({code,decision,review:request?.review}));
      if (!current()) return;
      const data=JSON.parse(raw) as Request&{status:number};
      if (data.status>=200 && data.status<300) {
        if (decision) done.set(decision);
        else review.set({...data,code});
      } else {
        if ([400,401,409].includes(data.status)) review.set(null);
        error.set(()=>data.status===400?t().errorInvalidOrExpired:data.status===401?t().errorUnauthorized:
          data.status===409?copy().requestChanged:
          data.status===429?t().errorRateLimited:t().errorGeneric.replace("{{detail}}","HTTP "+data.status));
      }
    } catch(e) {
      if (current()) error.set(()=>t().errorGeneric.replace("{{detail}}",()=>e instanceof Error?e.message:String(e)));
    } finally {
      if (current()) busy.set("");
    }
  }
  const another=()=>{done.set(null);review.set(null);input.set("");error.set("");};
  return <Dialog open accessibilityLabel={t().title} backdropClass="bg-black/50"
    onOpenChange={e=>{if (!e.open) props.close();}}
    class="m-auto w-[460px] max-w-[94%] max-h-[90%] bg-background border border-border rounded-xl overflow-hidden">
    <View class="flex-row px-5 py-4 items-center border-b border-divider">
      <Text class="flex-1 text-base text-foreground font-semibold">{t().title}</Text>
      <Button testID="signin-close" class={ICON_BTN_24} accessibilityLabel={copy().close} onPress={props.close}>
        <Icon name="x" size={14}/>
      </Button>
    </View>
    <Scroll class="shrink" contentClass="gap-4 p-5">
      <Text class={muted}>{t().accountLine.replace("{{host}}",()=>host(account.relayUrl))
        .replace("{{displayName}}",()=>account.displayName||account.accountId)}</Text>
      {done()?<View class="gap-3">
        <Text class={label}>{done()==="approve"?t().approvedTitle:t().deniedTitle}</Text>
        <Text class={muted}>{done()==="approve"?t().approvedBody:t().deniedBody}</Text>
        <View class="flex-row justify-end gap-2">
          <Button testID="signin-another" class={button} onPress={another}><Text class={label}>{t().anotherCta}</Text></Button>
          <Button class={primary} onPress={props.close}><Text class="text-sm text-primary-foreground">{t().doneCta}</Text></Button>
        </View>
      </View>:review()?<View class="gap-3">
        <Text class={label}>{t().confirmPrompt}</Text>
        <View class="rounded-md border border-border p-3 gap-1">
          <Text class={muted}>{t().deviceLabel}</Text>
          <Text class={label}>{kinds()[review()!.details.deviceKind]}</Text>
          {review()!.digits?<View class="gap-1 py-2">
            <Text class={muted}>{t().fingerprintLabel}</Text>
            <Text class="text-lg font-mono text-foreground">{review()!.digits}</Text>
            <Text class={muted}>{t().fingerprintHint}</Text>
          </View>:null}
          {review()!.details.requestedFrom?<View><Text class={muted}>{t().fromLabel}</Text>
            <Text class={label}>{review()!.details.requestedFrom}</Text></View>:null}
          {review()!.details.userAgent?<View><Text class={muted}>{t().clientLabel}</Text>
            <Text class={label}>{review()!.details.userAgent}</Text></View>:null}
          <Text class={muted}>{t().codeLabel}</Text>
          <Text class="text-sm font-mono text-foreground">{formatUserCode(review()!.code)}</Text>
        </View>
        <View class="flex-row justify-end gap-2">
          <Button testID="signin-deny" disabled={!!busy()} class={button} onPress={()=>void send("deny")}>
            <Text class={label}>{busy()==="deny"?t().denying:t().denyCta}</Text>
          </Button>
          <Button testID="signin-approve" disabled={!!busy()} class={primary} onPress={()=>void send("approve")}>
            <Text class="text-sm text-primary-foreground">{busy()==="approve"?t().approving:t().approveCta}</Text>
          </Button>
        </View>
      </View>:<View class="gap-2">
        <Text class={label}>{t().inputLabel}</Text>
        <Input testID="signin-code" autoFocus accessibilityLabel={t().inputLabel} value={input()}
          class="h-9 px-3 text-sm text-foreground rounded-md border border-input" disabled={!!busy()}
          placeholder={t().inputPlaceholder} onChange={e=>input.set(e.value)} onSubmit={()=>void send()}/>
        <Button testID="signin-review" class={primary} disabled={!!busy()} onPress={()=>void send()}>
          <Text class="text-sm text-primary-foreground">{busy()?t().reviewing:t().reviewCta}</Text>
        </Button>
      </View>}
      {error()?<Text role="alert" class="text-xs text-destructive">{error()}</Text>:null}
    </Scroll>
  </Dialog>;
}
