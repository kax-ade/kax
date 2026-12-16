import { accountLabels } from "../accountLabels";
import { cleanup, openUrl, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Input } from "../ui/Input";
import type { KaxStore } from "../store";
import type { RelayAccountSummary } from "../types";
import { settingsLabels } from "../locale";

const button="self-start h-8 px-3 justify-center rounded-md border border-input hover:bg-accent disabled:opacity-40";

export function DeleteAccount(props:{store:KaxStore;account:RelayAccountSummary;deleted:(message:()=>string)=>void}) {
  const account=props.account;
  const copy=()=>accountLabels(props.store.settings().locale);
  const store=props.store;
  const t=()=>settingsLabels(store.settings().locale).deleteAccount;
  let url:URL;
  try { url=new URL(account.relayUrl); } catch { return null; }
  if (!["http:","https:"].includes(url.protocol) || url.username || url.password || url.pathname!=="/" || url.search || url.hash) return null;
  const host=(message:string)=>message.replace("{{host}}",()=>url.host);
  const opened=signal(false);
  const busy=signal(false);
  const password=signal("");
  const error=signal<()=>string>(()=>"");
  const blocked=signal<{name:string;reason?:string}[]|null>(null);
  const describe=(w:{name:string;reason?:string})=>t().blockedItem.replace(/{{(workspace|reason)}}/g,(_,key)=>
    key==="workspace"?w.name:w.reason==="sole owner"?t().blockedSoleOwner:w.reason==="in use"?t().blockedInUse:t().blockedOther);
  let restore=false;
  cleanup(()=>password.set(""));
  function close() {
    if (busy()) return;
    password.set("");
    error.set(()=>"");
    blocked.set(null);
    restore=true;
    opened.set(false);
  }
  async function submit() {
    if (!opened() || busy() || store.relayBusy() || blocked() || !password()) return;
    busy.set(true);
    error.set(()=>"");
    try {
      const request=store.deleteAccount(account,password());
      password.set("");
      const result=await request;
      switch(result.kind) {
        case "deleted":
          opened.set(false);
          props.deleted(()=>host(t().deleted)+(result.cleanupFailed?" "+copy().cleanup:""));
          break;
        case "workspace-in-use":
          blocked.set(result.workspaces??[]);
          break;
        case "password-required":error.set(()=>t().passwordRequired);break;
        case "password-incorrect":error.set(()=>t().passwordIncorrect);break;
        case "administrator":error.set(()=>t().administrator);break;
        case "signed-out":error.set(()=>t().signedOut);break;
      }
    } catch(err) { error.set(()=>err instanceof Error?err.message:String(err)); }
    finally { password.set("");busy.set(false); }
  }
  async function browser() {
    if (busy()) return;
    try { if ((await openUrl(new URL("/account",url).href)).opened) return; } catch { /* Show a usable address below. */ }
    error.set(()=>copy().browser.replace("{{url}}",()=>url.origin+"/account"));
  }
  return <View class="gap-2">
    {!opened()?<Button class={button} testID={"delete-account-"+account.accountId} accessibilityLabel={t().openAria}
      ref={node=>{if (node && restore) {restore=false;node.focus();}}}
      disabled={store.relayBusy()} onPress={()=>opened.set(true)}><Text class="text-xs text-destructive">{t().open}</Text></Button>:<>
      {blocked()?<>
        <Text role="alert" class="text-xs text-destructive">{t().blocked}</Text>
        {blocked()?.map(item=><Text class="text-xs text-foreground">{describe(item)}</Text>)}
        <Text class="text-xs text-muted-foreground">{t().blockedRemedy}</Text>
      </>:<>
        <Text class="text-xs text-destructive">{host(t().warning)}</Text>
        <Text class="text-xs text-foreground">{t().passwordLabel}</Text>
        <Input testID={"account-password-"+account.accountId} class="h-8 px-2 text-xs text-foreground border border-input rounded-md"
          masked autoFocus autoComplete="current-password" accessibilityLabel={t().passwordLabel} disabled={busy()}
          value={password()} onChange={e=>password.set(e.value)} onSubmit={()=>void submit()}/>
        <Button class="self-start" disabled={busy()} onPress={()=>void browser()}><Text class="text-xs text-foreground underline">{t().openBrowser}</Text></Button>
      </>}
      {error()()?<Text class="text-xs text-destructive" role="alert">{error()()}</Text>:null}
      <View class="flex-row gap-2 flex-wrap">
        {!blocked()?<Button class={button} testID={"account-erase-"+account.accountId} accessibilityLabel={t().confirmAria}
          disabled={!password() || store.relayBusy() || busy()} onPress={()=>void submit()}>
          <Text class="text-xs text-destructive">{busy()?t().deleting:t().confirm}</Text>
        </Button>:null}
        <Button class={button} testID={"account-delete-close-"+account.accountId} disabled={busy()} onPress={close}>
          <Text class="text-xs text-foreground">{blocked()?t().close:t().cancel}</Text>
        </Button>
      </View>
    </>}
  </View>;
}
