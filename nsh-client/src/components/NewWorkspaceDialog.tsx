import { cleanup, signal, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { Input } from "../ui/Input";
import { project } from "../../../packages/client/src/i18n/catalogs/en/project";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";

export function NewWorkspaceDialog(props:{store:KaxStore;close:()=>void}) {
  const t=project.orgDialogs;
  const name=signal("");
  const error=signal("");
  const busy=props.store.workspaceRequest;
  let current=true;
  cleanup(()=>{current=false;});
  async function submit() {
    if (!current || busy() || !name().trim()) return;
    error.set("");
    try {
      await props.store.createWorkspace(name());
      if (current) props.close();
    } catch(e) {
      if (current) error.set(e instanceof Error?e.message:String(e));
    }
  }
  return <Dialog open accessibilityLabel={t.newWorkspaceTitle} onOpenChange={e=>{if (!e.open) props.close();}}
    backdropClass="bg-black/50" class="m-auto w-96 max-w-[94%] rounded-xl bg-background border border-border p-6 gap-4">
    <Text class="text-lg font-semibold text-foreground">{t.newWorkspaceTitle}</Text>
    <View class="gap-2">
      <Text class="text-xs text-foreground">{t.nameLabel}</Text>
      <Input testID="new-workspace-name" accessibilityLabel={t.nameAria} autoFocus
        class="px-3 h-9 text-sm text-foreground border border-border rounded-md"
        disabled={busy()} value={name()} onChange={e=>name.set(e.value)} onSubmit={()=>void submit()}/>
      {error()?<Text role="alert" accessibilityLabel={t.errorAria} class="text-xs text-destructive">{error()}</Text>:null}
      <View class="flex-row gap-2 justify-end">
        <Button testID="new-workspace-cancel" class="h-9 px-3 justify-center rounded-md hover:bg-accent" onPress={props.close}>
          <Text class="text-sm text-foreground">{t.cancel}</Text>
        </Button>
        <Button testID="new-workspace-create" class="h-9 flex-row gap-2 items-center px-3 rounded-md bg-primary disabled:opacity-50"
          disabled={busy() || !name().trim()} accessibilityState={{busy:busy()}} onPress={()=>void submit()}>
          {busy()?<Icon name="loader" size={14}/>:null}
          <Text class="text-sm text-primary-foreground">{t.createCta}</Text>
        </Button>
      </View>
    </View>
  </Dialog>;
}
