import { cleanup, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { settings } from "../../../packages/client/src/i18n/catalogs/en/settings";
import type { KaxStore } from "../store";
import type { RelayAccountSummary } from "../types";
import { signedIn } from "./ApproveSignIn";
import { Icon } from "../ui/icons";

const t=settings.exportData;
const button="px-3 h-8 justify-center rounded-md border border-input hover:bg-accent disabled:opacity-40";
const muted="text-xs text-muted-foreground";

export function AccountExport(props:{store:KaxStore;account:RelayAccountSummary;publicKey?:string}) {
  const {store,account,publicKey}=props;
  const key=publicKey!==undefined;
  const id=account.accountId;
  const consent=signal(false);
  const busy=signal(false);
  const status=signal("");
  const problem=signal("");
  const host=()=>{
    try {return new URL(account.relayUrl).host;} catch {return account.relayUrl;}
  };
  let live=true;
  cleanup(()=>{live=false;});
  const current=()=>live && signedIn(store,account);
  async function save(){
    if (!current() || busy() || (key && (!consent() || !publicKey))) return;
    busy.set(true);
    status.set("");
    problem.set("");
    try {
      const outcome=await store.exportAccount(account,publicKey??null);
      if (!current()) return;
      if (outcome==="expired") problem.set(t.signedOut);
      else if (outcome==="saved") status.set(key?"Saved. Keep it in a password manager, then delete the file itself.":t.saved);
      else if (outcome==="cancelled" && !key) status.set(t.cancelled);
      consent.set(false);
    } catch(e) {
      if (current()) problem.set(e instanceof Error?e.message:String(e));
    } finally {
      if (live) busy.set(false);
    }
  }
  return <View class="gap-1">
    {consent()?<View class="gap-2 rounded-md p-3 border border-destructive">
      <View class="flex-row gap-2 items-center">
        <Icon name="warning" size={15} tone="destructive"/>
        <Text class="text-foreground font-medium text-xs">The exported file IS your account.</Text>
      </View>
      <Text class={muted}>Anyone who has it can sign in as you on a new device, approve new devices, and read your archived sessions. It never expires: generating a new recovery code does not revoke it. Save it in a password manager rather than leaving it in a downloads folder.</Text>
      <View class="flex-row flex-wrap justify-end gap-2">
        <Button testID={"cancel-key-"+id} class={button} disabled={busy()}
          onPress={()=>{consent.set(false);problem.set("");}}>
          <Text class="text-foreground text-xs">Cancel</Text>
        </Button>
        <Button testID={"save-key-"+id} accessibilityLabel="Choose where to save it" disabled={busy()}
          class="px-3 h-8 justify-center rounded-md bg-primary disabled:opacity-40" onPress={()=>void save()}>
          <Text class="text-primary-foreground text-xs">{busy()?"Exporting...":"Choose where to save it"}</Text>
        </Button>
      </View>
    </View>:<View class="gap-1 items-start">
      {!key?<Text class={muted}>{t.hint.replace("{{host}}",host)}</Text>:null}
      <Button testID={(key?"export-key-":"download-")+id} class={button} disabled={busy()}
        accessibilityLabel={key?"Export recovery key":t.openAria} onPress={()=>{
          if (key) {status.set("");consent.set(true);}
          else void save();
        }}>
        <Text class="text-foreground text-xs">{key?"Export recovery key":busy()?t.exporting:t.open}</Text>
      </Button>
    </View>}
    {status()?<Text class={muted}>{status()}</Text>:null}
    {problem()?<Text role="alert" class="text-xs text-destructive">{problem()}</Text>:null}
  </View>;
}
