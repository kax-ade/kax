import { effect, keymap, Text, View } from "nsh";
import { Button, Dialog, Menu, MenuItem } from "nsh/base";
import { Input } from "../../ui/Input";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { modelOptionFor } from "../../../../packages/client/src/components/modelOptions";
import type { KaxStore } from "../../store";
import { ProviderIcon, providerLabel } from "../../ui/ProviderIcon";
import { Icon } from "../../ui/icons";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS } from "../../ui/tokens";

const t=session.providerFork;
const action="rounded-md px-3 py-2 hover:bg-accent disabled:opacity-40";
const primary="rounded-md bg-primary px-3 py-2 disabled:opacity-40";
export function ProviderConfirmation(props:{store:KaxStore}) {
  const f=props.store.providerFork;
  return <View>{f.intent()?<Dialog open accessibilityLabel={t.title} onOpenChange={e=>{if (!e.open) f.cancel();}}
    backdropClass="bg-black/50" class="m-auto w-[480px] max-w-[94%] bg-background rounded-xl border border-border p-5 gap-3">
    <Text class="text-lg font-semibold text-foreground">{t.title}</Text>
    <Text class="text-sm text-muted-foreground">{t.warning.replace("{{vendor}}",providerLabel(f.intent()!.vendor))}</Text>
    <View class="flex-row items-center justify-end gap-2">
      <Button class={action} onPress={f.cancel}><Text class="text-sm text-foreground">{t.cancel}</Text></Button>
      <Button testID="provider-confirm" class={primary} disabled={!f.intent() || !f.canChoose(f.intent()!.vendor)}
        onPress={f.confirm}><Text class="text-sm text-primary-foreground">{t.confirm}</Text></Button>
    </View>
  </Dialog>:null}</View>;
}

export function ProviderDraft(props:{store:KaxStore}) {
  const f=props.store.providerFork;
  const d=f.draft;
  const locked=()=>f.busy() || !!d()?.pending;
  const modelLabel=()=>{
    const model=f.selectedModel();
    const row=modelOptionFor(f.choices(),model);
    if (!row) return model ?? session.transcript.modelPlaceholder;
    return model===row.longContextId?session.transcript.longContextPill.replace("{{model}}",()=>row.label):row.label;
  };
  effect(()=>{
    if (d() && f.canSend()) return keymap.bind("mod+enter",()=>void f.send(),{when:"always",overFocused:true});
  });
  return <View class="mx-3 mb-3 rounded-xl border border-border bg-background p-3 gap-2">
    <View class="flex-row gap-2 items-center">
      <ProviderIcon vendor={d()?.vendor ?? ""}/>
      <Text class="flex-1 text-sm font-medium text-foreground">{t.draftTitle.replace("{{vendor}}",providerLabel(d()?.vendor ?? ""))}</Text>
      <Button testID="provider-close" disabled={f.busy()} class={action} accessibilityLabel={t.cancel} onPress={f.cancel}>
        <Icon name="x" size={14} tone="muted"/>
      </Button>
    </View>
    <Text class="text-xs text-muted-foreground">{d()?.pending?t.uncertain:d()?.target?t.created:t.virtual}</Text>
    {f.error()?<Text class="text-xs text-destructive">{f.error()}</Text>:null}
    <Input testID="provider-text" accessibilityLabel={t.message} multiline disabled={locked()} value={d()?.text ?? ""}
      onChange={e=>f.edit(e.value)} placeholder={t.message} class="p-2 h-[76px] text-sm text-foreground"/>
    <View class="flex-row flex-wrap gap-2 items-center">
      <Menu placement="top" popupClass={MENU_POPUP_CLASS} trigger={<Button class={action+" flex-row items-center gap-1 shrink"}
        testID="provider-draft-model" accessibilityLabel={session.transcript.modelAria} disabled={locked() || !!d()?.requestId}>
        <Text class="text-xs text-foreground shrink truncate">{modelLabel()}</Text>
        <Icon name="chevronUp" size={12} tone="muted"/>
      </Button>}>
        {f.choices().map(m=><MenuItem class={MENU_ITEM_CLASS} onSelect={()=>f.edit(d()?.text ?? "",m.id)}>
          <Text class="text-xs text-foreground">{m.label}</Text>
        </MenuItem>)}
      </Menu>
      <View class="flex-1"/>
      {d()?.target?<Button class={action} disabled={f.busy()} onPress={f.inspect}>
        <Text class="text-xs text-primary-ink">{t.inspect}</Text>
      </Button>:null}
      {d()?.pending && !f.busy()?<Button class={action} onPress={f.prepareResend}>
        <Text class="text-xs text-foreground">{session.rewind.prepareResend}</Text>
      </Button>:null}
      <Button testID="provider-send" class={primary} disabled={!f.canSend()} onPress={()=>void f.send()}>
        <Text class="text-xs text-primary-foreground">{t.send}</Text>
      </Button>
    </View>
  </View>;
}
