import { effect, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { spawn } from "../../../../packages/client/src/i18n/catalogs/en/spawn";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";

const labels = spawn.permissionPrompt;

export function PermissionPrompt(props:{store:KaxStore}) {
  const {store} = props;
  const bar = store.permission;
  const target = store.permissionTarget;
  const armed = signal<string|null>(null);
  const sent = () => store.sentPrompts().has(target() ?? "");
  effect(()=>{
    const id = target();
    armed.set(null);
    if (!id) return;
    // A second click on the first request must not approve its replacement.
    const timer = setTimeout(()=>armed.set(id),400);
    return ()=>clearTimeout(timer);
  });
  const ready = () => !!target() && armed() === target() && !sent();
  return <View class="items-center px-4">
    {bar().pending && !bar().resolution ? <View class="w-full max-w-[800px] my-2">
      {store.decisionBlock() && !bar().withdrawal ?
        <Text class="px-3 py-2 text-sm text-muted-foreground">{store.decisionBlock()}</Text> :
        <View class="rounded-md px-3 py-2 flex-row flex-wrap items-center gap-2 bg-warn/20" accessibilityLabel={labels.title}>
          <Text class="text-sm text-foreground shrink max-w-full">{labels.body.replace("{{tool}}",()=>bar().tool)}</Text>
          <View class="flex-1"/>
          {bar().withdrawal ? <View class="flex-row items-center gap-1 shrink">
            <Icon name="ban" size={12} tone="muted"/>
            <Text class="text-sm text-muted-foreground shrink">{labels.withdrawn.replace("{{reason}}",()=>bar().withdrawal?.reason ?? "")}</Text>
          </View> : <View class="flex-row gap-2">
            <Button testID="approve-once-btn" class="px-3 h-8 justify-center rounded-md bg-primary disabled:opacity-40"
              disabled={!ready()} onPress={()=>{if (ready()) store.decidePermission(armed(),"allow");}}>
              <Text class="text-xs text-primary-foreground font-semibold">{sent() ? labels.sending : labels.allow}</Text>
            </Button>
            <Button testID="deny-approval-btn" class="px-3 h-8 justify-center rounded-md bg-muted hover:bg-accent disabled:opacity-40"
              disabled={!target() || sent()} onPress={()=>store.decidePermission(target(),"deny")}>
              <Text class="text-xs text-foreground font-semibold">{sent() ? labels.sending : labels.deny}</Text>
            </Button>
          </View>}
        </View>}
    </View> : null}
  </View>;
}
