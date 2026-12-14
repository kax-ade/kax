import { effect, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";

const l=session.sessionPanel;
const button="rounded border border-border hover:bg-accent px-2 py-1 disabled:opacity-50";
function LeaseCountdown(props:{deadline:()=>string|undefined}) {
  const remaining=signal("");
  effect(()=>{
    const end=Date.parse(props.deadline() || "");
    if (!Number.isFinite(end)) {remaining.set("");return;}
    function tick() {
      const seconds=Math.ceil((end-Date.now())/1000);
      remaining.set(seconds<=0 ? session.turn.expired : seconds<60 ?
        session.turn.secondsLeft.replace("{{count}}",String(seconds)) :
        session.turn.minutesLeft.replace("{{count}}",String(Math.ceil(seconds/60))));
      return seconds>0;
    }
    if (!tick()) return;
    const timer=setInterval(()=>{if (!tick()) clearInterval(timer);},1000);
    return ()=>clearInterval(timer);
  });
  return <View>{remaining()?<Text class="text-xs text-muted-foreground" accessibilityLabel={session.leaseCountdown.aria}>
    {"- "+remaining()}
  </Text>:null}</View>;
}

export function KeyboardLease(props:{store:KaxStore}) {
  const k=props.store.keyboard;
  const name=(text:string)=>text.replace("{{name}}",()=>k.turn()?.holder?.name || l.someone);
  return <View>{k.visible()?<View class="gap-1 px-3 py-1">
    <View class="flex-row items-center flex-wrap gap-2" accessibilityLabel={l.keyboardAria}>
      <Icon name="keyboard" size={14} tone="muted"/>
      <Text class="text-xs text-muted-foreground">{k.mine()?l.holderIsYou:k.turn()?.holder?name(l.holderIsOther):l.keyboardFree}</Text>
      {k.turn()?.holder?<LeaseCountdown deadline={()=>k.turn()?.expiresAt ?? undefined}/>:null}
      {k.mine() || !k.observer()?<Button testID="keyboard-action" class={button} onPress={k.request}
        disabled={!k.enabled() || !!k.pending()}>
        <Text class="text-xs text-foreground">{k.pending()?l.asking:k.mine()?l.release:k.turn()?.holder?name(l.takeKeyboardFrom):l.takeKeyboard}</Text>
      </Button>:<Text class="text-xs text-muted-foreground">{l.observerNoKeyboard}</Text>}
    </View>
    {k.turn()?.takenFrom && k.turn()?.takenFrom?.userId===props.store.viewerId()?
      <Text class="text-xs text-destructive">{name(l.keyboardTakenFromYou)}</Text>:null}
    {k.error()?<Text class="text-xs text-destructive">{k.error()}</Text>:null}
    {k.confirming()?<View class="p-3 rounded-lg border border-border gap-2">
      <Text class="text-sm font-medium text-foreground">{name(l.takeKeyboardTitle)}</Text>
      <Text class="text-xs text-muted-foreground">{name(l.takeKeyboardBody)}</Text>
      <View class="flex-row gap-2">
        <Button testID="keyboard-confirm" class={button} onPress={k.confirm}><Text class="text-xs text-foreground">{l.takeKeyboardConfirm}</Text></Button>
        <Button testID="keyboard-leave" class={button} onPress={k.cancel}><Text class="text-xs text-foreground">{l.takeKeyboardCancel}</Text></Button>
      </View>
    </View>:null}
  </View>:null}</View>;
}
