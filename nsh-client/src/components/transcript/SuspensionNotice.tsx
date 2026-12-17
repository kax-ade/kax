import { effect, signal, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";

export function SuspensionNotice(props:{store:KaxStore}) {
  const {store} = props;
  const labels = session.providerFork;
  const reason = () => store.activeSession()?.suspension?.reason === "rewound" ? session.rewind : labels;
  const confirming = signal<string|null>(null);
  effect(()=>{
    if (confirming() !== store.resumeKey() || store.resuming()) confirming.set(null);
  });
  return <View>
    <Button testID="suspended-composer" class="min-h-16 flex-row items-center justify-center gap-2 rounded-t-xl px-4 py-3 hover:bg-accent"
      disabled={!store.resumeKey() || !!store.resuming()} onPress={()=>confirming.set(store.resumeKey())}>
      <Icon name={store.resuming() ? "loader" : "play"} size={16} tone="muted"/>
      <Text class="text-xs text-muted-foreground text-center shrink">{store.resumeKey() ? reason().suspended : labels.suspendedLabel}</Text>
    </Button>
    {store.resumeError() ? <Text class="text-xs text-destructive px-4 pb-2">{store.resumeError()}</Text> : null}
    {confirming() && confirming() === store.resumeKey() ?
      <Dialog open accessibilityLabel={labels.resume} onOpenChange={e=>{if (!e.open) confirming.set(null);}}
        backdropClass="bg-black/50" class="m-auto w-[512px] max-w-[94%] bg-background rounded-xl border border-border p-6 gap-4">
        <Text class="text-lg font-semibold text-foreground">{labels.resume}</Text>
        <Text class="text-sm text-muted-foreground">{reason().resumeNote}</Text>
        <View class="flex-row justify-end gap-2">
          <Button testID="resume-cancel" class="rounded-md bg-muted px-3 h-8 justify-center hover:bg-accent"
            onPress={()=>confirming.set(null)}><Text class="text-xs text-foreground">{labels.cancel}</Text></Button>
          <Button testID="resume-confirm" class="rounded-md bg-primary px-3 h-8 justify-center"
            onPress={()=>{const key = confirming(); confirming.set(null); store.resumeSession(key);}}>
            <Text class="text-xs text-primary-foreground">{labels.resume}</Text>
          </Button>
        </View>
      </Dialog> : null}
  </View>;
}
