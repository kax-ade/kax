import { cleanup, openUrl, signal, Text, View } from "nsh";
import { Button, Dialog, Input } from "nsh/base";
import { shellInfo } from "nsh/updater";
import { signin } from "../../../packages/client/src/i18n/catalogs/en/signin";
import { parseServerInvite } from "../../../packages/client/src/relay/invite";
import { probeRelay, type RelayProbe } from "../../../packages/client/src/relay/version";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { ICON_BTN_24 } from "../ui/tokens";

const t = signin.relayStep;
const d = signin.dialog;
const label = "text-xs font-medium text-foreground";
const muted = "text-xs text-muted-foreground";
const button = "h-8 px-3 rounded-md bg-primary hover:bg-primary/90 items-center justify-center disabled:opacity-40";
const link = "self-center px-2 py-1 rounded hover:bg-accent";

function explain(result: Exclude<RelayProbe,{kind:"ok"}>, host:string, version:string) {
  switch (result.kind) {
    case "malformed": return result.detail;
    case "insecure": return t.errorInsecure.replace("{{host}}",host);
    case "not-kax": return t.errorNotKax.replace("{{host}}",host);
    case "unreachable": return t.errorUnreachable.replace("{{host}}",host);
    case "incompatible": return t.errorIncompatible.replace("{{host}}",host)
      .replace("{{version}}",version).replace("{{minimum}}",result.minClientVersion);
  }
}

export function JoinServer(props:{store:KaxStore;close:()=>void;fetchImpl?:typeof fetch;launch?:(url:string)=>Promise<void>}) {
  const official = props.store.officialRelay().trim();
  const custom = signal(!official);
  const address = signal("");
  const busy = signal(false);
  const warning = signal("");
  const error = signal("");
  const resolved = signal("");
  const request = signal<{userCode:string;verificationUrl:string;interval:number}|null>(null);
  const login = props.store.serverLogin;
  const target = () => custom() ? address() : official;
  const version = shellInfo().version || "dev";
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function cancel() {
    revision++;
    clearTimeout(timer);
    if (resolved()) login.cancel();
  }
  cleanup(cancel);

  function reset() {
    cancel();
    request.set(null);
    busy.set(false);
    warning.set("");
    error.set("");
    resolved.set("");
  }

  async function launch(url:string) {
    try {
      if (props.launch) await props.launch(url);
      else await openUrl(url);
    } catch { /* The verification address remains available to copy. */ }
  }

  async function begin() {
    if (busy() || !resolved()) return;
    const id = ++revision;
    busy.set(true);
    error.set("");
    const fail = () => {
      if (revision!==id) return;
      login.cancel();
      request.set(null);
      busy.set(false);
      error.set(signin.clerk.failed);
    };
    const poll = async () => {
      if (id!==revision) return;
      try {
        const account = await login.poll();
        if (id!==revision) return;
        if (!account) {
          timer = setTimeout(poll, request()!.interval*1000);
          return;
        }
        request.set(null);
        try {
          await login.finish(account);
          if (id===revision) props.close();
        } catch {
          if (id!==revision) return;
          busy.set(false);
          error.set("Account saved. Open Servers to retry the connection.");
        }
      } catch { fail(); }
    };
    try {
      const raw = await login.begin(resolved());
      if (id!==revision) return;
      const details = JSON.parse(raw);
      request.set(details);
      timer = setTimeout(poll, details.interval*1000);
      void launch(details.verificationUrl);
    } catch { fail(); }
  }

  async function check(accepted = false) {
    if (busy()) return;
    const invite = parseServerInvite(accepted ? warning() : target());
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
      if (result.kind === "ok") resolved.set(result.url);
      else if (result.kind === "insecure" && !accepted) warning.set(result.url);
      else error.set(explain(result,host,version));
    } catch {
      if (id === revision) error.set(t.errorUnreachable.replace("{{host}}",host));
    } finally {
      if (id === revision) busy.set(false);
    }
  }
  function switchAddress(useCustom:boolean) {
    reset();
    custom.set(useCustom);
    if (!useCustom) void check();
  }
  if (official) void check();

  return <Dialog open accessibilityLabel={d.aria} backdropClass="bg-black/50"
    onOpenChange={e=>{if (!e.open) props.close();}}
    class="m-auto w-[440px] max-w-[94%] max-h-[90%] bg-background border border-border rounded-xl overflow-hidden">
    <View class="flex-row px-5 py-4 items-center border-b border-divider">
      <Text class="flex-1 text-base text-foreground font-semibold">{resolved()?d.titleCredentials:d.titleRelay}</Text>
      <Button testID="join-close" class={ICON_BTN_24} accessibilityLabel="Close" onPress={props.close}>
        <Icon name="x" size={14}/>
      </Button>
    </View>
    <View class="gap-4 p-5">
      {resolved() ? <>
        <Text class={muted}>{resolved()}</Text>
        <Button testID="join-browser" class={button} disabled={busy()} onPress={()=>void begin()}>
          <Text class="text-xs text-primary-foreground">Continue in browser</Text>
        </Button>
        {request() ? <>
          <View selectable><Text class="text-lg font-mono text-center text-foreground">{request()!.userCode}</Text></View>
          <Button class={link} onPress={()=>void launch(request()!.verificationUrl)}>
            <Text class={label}>{signin.clerk.openBrowser}</Text>
          </Button>
          <View selectable><Text class={muted}>{request()!.verificationUrl}</Text></View>
        </> : null}
        {busy() ? <Text class={muted}>{signin.clerk.waiting}</Text> : null}
        {error() ? <Text role="alert" class="text-xs text-destructive">{error()}</Text> : null}
      </> : <>
        {custom() ? <View class="gap-2">
          <Text class={label}>{t.customLabel}</Text>
          <Input testID="join-address" autoFocus accessibilityLabel={t.urlAria}
            class="h-9 px-3 text-sm text-foreground rounded-md border border-input"
            placeholder={t.urlPlaceholder} value={address()}
            onChange={e=>{if (e.value!==address()) {reset();address.set(e.value);}}}
            onSubmit={()=>void check()}/>
        </View> : busy() && !warning() ?
          <Text class={muted}>{t.checkingRelay.replace("{{host}}",official)}</Text> : null}
        {error() ? <Text role="alert" class="text-xs text-destructive">{error()}</Text> : null}
        {warning() ? <View class="gap-2 border border-warn rounded-md p-3">
          <Text class="text-sm font-semibold text-warn">{t.insecureTitle}</Text>
          <Text role="alert" class={muted}>{t.insecureBody.replace(/<\/?(host|scheme)>/g,"").replace("{{host}}",new URL(warning()).host)}</Text>
          <Button testID="join-accept-http" class={button} disabled={busy()} onPress={()=>void check(true)}>
            <Text class="text-xs text-primary-foreground">{busy()?t.checking:t.continueAnyway}</Text>
          </Button>
        </View> : null}
        {custom() || error() ? <Button testID="join-check" class={button} disabled={busy() || !target().trim()}
          onPress={()=>{ if (warning()) {reset();address.set("");} else void check(); }}>
          <Text class="text-xs text-primary-foreground">{busy()?t.checking:!custom()?t.retryCta:warning()?t.differentAddress:t.submitCta}</Text>
        </Button> : null}
      </>}
      {resolved() ? <Button testID="join-reset" class={link} onPress={()=>switchAddress(custom())}>
        <Text class={muted}>{d.startAgain}</Text>
      </Button> : null}
      {official ? <Button testID="join-switch" class={link} onPress={()=>switchAddress(!custom())}>
        <Text class={muted}>{custom()?d.useOfficialRelay:d.useCustomRelay}</Text>
      </Button> : null}
    </View>
  </Dialog>;
}
