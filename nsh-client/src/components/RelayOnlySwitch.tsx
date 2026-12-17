import { effect, signal, Text, View } from "nsh";
import { Button, Dialog, Switch } from "nsh/base";
import { sidebarCatalog } from "../locale";
import type { KaxStore } from "../store";
import type { RelayAccountSummary } from "../types";

export function RelayOnlySwitch(props:{store:KaxStore}) {
  const store=props.store;
  const connection=()=>sidebarCatalog(store.settings().locale).connection;
  const t=()=>connection().relayOnlySwitch;
  const dialog=()=>connection().reconnectForPrivacyDialog;
  const account=store.privacyAccount;
  const asking=signal<RelayAccountSummary|null>(null);
  const error=signal("");
  const same=(a:RelayAccountSummary,b:RelayAccountSummary|undefined)=>a.accountId===b?.accountId &&
    a.relayUrl===b.relayUrl && a.userId===b.userId;
  let generation=0;
  let last="";
  effect(()=>{
    const target=account();
    const key=JSON.stringify([target?.accountId,target?.relayUrl,target?.userId]);
    if(last!==key){last=key;generation++;error.set("");}
  });
  const enabled=()=>!!account()?.relayOnly;
  const connected=()=>store.relayState()==="connected";
  const live=()=>connected() && store.liveRelayOnly();
  const mismatch=()=>connected() && live()!==enabled();
  const status=()=>!connected() ? enabled()?t().pendingOn:t().pendingOff :
    enabled() ? live()?t().inEffect:t().notInEffect : live()?t().stillRelayOnly:t().visible;
  effect(()=>{
    const target=account(),prompt=asking();
    if (prompt && (!connected() || !same(prompt,target))) asking.set(null);
  });
  async function save(target:RelayAccountSummary,next:boolean) {
    asking.set(null);
    if(!same(target,account()) || store.relayBusy())return;
    const id=++generation;
    error.set("");
    try {await store.saveRelayOnly(target,next);}
    catch (e) {if(id===generation && same(target,account()))error.set(String(e));}
  }
  return <View>
    {account()?<View class="gap-1">
      <View class="flex-row items-center gap-2">
        <Switch testID="settings-relay-only" checked={enabled()} disabled={store.relayBusy()}
          accessibilityLabel={t().toggleAria}
          class="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5"
          thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
          onChange={e=>{const target=account();if(!target)return;if(e.checked && connected()) asking.set(target);else void save(target,e.checked);}}/>
        <Text class="text-xs text-muted-foreground">{t().toggleLabel}</Text>
      </View>
      <Text accessibilityLabel={t().statusAria} accessibilityLiveRegion="polite"
        class={mismatch()?"text-xs text-warn":"text-xs text-muted-foreground"}>{status()}</Text>
      {enabled() && mismatch()?<Button testID="privacy-reconnect" class="self-start p-1" disabled={store.relayBusy()} onPress={()=>asking.set(account()??null)}>
        <Text class="text-xs text-warn underline">{t().reconnectCta}</Text>
      </Button>:null}
      {error()?<Text role="alert" class="text-xs text-destructive">{error()}</Text>:null}
      {asking()?<Dialog open accessibilityLabel={dialog().title} backdropClass="bg-black/50"
        class="m-auto w-[480px] max-w-[95%] bg-background border border-border shadow-lg rounded-xl p-5 gap-3"
        onOpenChange={e=>{if (!e.open) asking.set(null);}}>
        <Text class="text-base font-semibold text-foreground">{dialog().title}</Text>
        <Text class="text-sm text-muted-foreground">{dialog().lead}</Text>
        <Text class="text-sm text-muted-foreground">{dialog().whatGoes}</Text>
        <Text class="text-sm text-muted-foreground">{"\u2022 "+dialog().pendingCommand}</Text>
        <View class="flex-row justify-end flex-wrap gap-2">
          <Button testID="privacy-cancel" class="rounded-md border border-border hover:bg-accent px-3 py-2"
            onPress={()=>asking.set(null)}><Text class="text-sm text-foreground">{dialog().cancel}</Text></Button>
          <Button testID="privacy-confirm" disabled={store.relayBusy()} class="rounded-md bg-primary px-3 py-2"
            onPress={()=>{const target=asking();if(target) void save(target,true);}}>
            <Text class="text-sm font-medium text-primary-foreground">{dialog().confirm}</Text>
          </Button>
        </View>
      </Dialog>:null}
    </View>:null}
  </View>;
}
