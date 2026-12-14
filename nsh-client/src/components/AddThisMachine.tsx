import { Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { TOOLTIP_CLASS } from "../ui/tokens";
import { project } from "../../../packages/client/src/i18n/catalogs/en/project";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import { connection } from "../../../packages/client/src/i18n/catalogs/en/connection";

export function AddThisMachine(props:{store:KaxStore}) {
  const setup=props.store.enrollment;
  const t=session.chatList;
  const offline=connection.relayOffline.controlTooltip;
  const consent=project.workspaceDialog.trustedConsentLabel;
  return <>{setup.visible()?<View class="mx-1 mb-2 gap-2 rounded-md border border-border bg-muted/30 p-2">
    <View class="flex-row gap-2">
      <Icon name="monitor" size={16} tone="muted"/>
      <View class="flex-1">
        <Text class="text-xs font-medium text-foreground">{t.addThisMachinePrompt}</Text>
        <Text class="text-xs text-muted-foreground">{t.addThisMachineDetail}</Text>
      </View>
    </View>
    {setup.trusted()?<Button testID="enrol-consent" role="checkbox" accessibilityLabel={consent}
      accessibilityState={{checked:setup.checked()}} disabled={setup.offline() || setup.busy()}
      class="flex-row gap-2 items-start" onPress={setup.toggle}>
      <Icon name={setup.checked()?"check":"square"} size={15}/>
      <Text class="flex-1 text-[11px] text-muted-foreground">{consent}</Text>
    </Button>:null}
    <Button testID="enrol-add" accessibilityLabel={t.addThisMachineAria}
      accessibilityState={{busy:setup.busy()}} disabled={setup.blocked()}
      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">
        {setup.offline()?offline:setup.busy()?t.addingThisMachine:t.addThisMachineTitle}
      </Text></Tooltip>}
      class="flex-row items-center justify-center gap-1 rounded-md border border-border bg-background p-1.5 hover:bg-muted disabled:opacity-50"
      onPress={()=>void setup.add()}>
      {setup.busy()?<Icon name="loader" size={14}/>:null}
      <Text class="text-xs text-foreground font-medium">{setup.busy()?t.addingThisMachine:t.addThisMachineCta}</Text>
    </Button>
    {setup.offline()?<Text class="text-xs text-muted-foreground">{offline}</Text>:null}
    {setup.error()?<Text role="alert" class="text-xs text-destructive">{setup.error()}</Text>:null}
  </View>:null}</>;
}
