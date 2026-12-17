import { signal, Text, View } from "nsh";
import { Button, Dialog, Menu, MenuItem } from "nsh/base";
import { sidebarCatalog } from "../../locale";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS, SECTION_LABEL } from "../../ui/tokens";
import { creationLabels, field, smallButton } from "./NewProjectPage";

type Editor = ReturnType<KaxStore["shared"]["edit"]>;
type Props = { store:KaxStore; editor:Editor; busy:boolean; run:(work:()=>Promise<void>)=>Promise<void> };

export function ProjectAccessStatus(props: Pick<Props,"editor"|"store">) {
  const editor=props.editor;
  const store=props.store;
  const offline=()=>sidebarCatalog(store.settings().locale).connection.relayOffline;
  return <>{store.shared.offline() ? <View class="flex-row items-center gap-2">
    <Text role="alert" class="text-xs text-destructive flex-1">{offline().controlTooltip}</Text>
    {store.outage.cached() ? <Button testID="retry-project-relay" class={smallButton}
      accessibilityLabel={offline().retryAria} disabled={!store.relayAccountId() || store.relayState()==="connecting"}
      onPress={()=>void store.outage.retry()}>
      <Text class="text-xs text-foreground">{offline().retry}</Text>
    </Button> : null}
  </View> : editor.failure() ? <View class="flex-row items-center gap-2">
    <Text class="text-xs text-destructive flex-1">{editor.failure()}</Text>
    <Button testID="retry-project-access" class={smallButton} onPress={() => void editor.load()}><Text class="text-xs text-foreground">{creationLabels(props.store).pages.members.retry}</Text></Button>
  </View> : <Text class="text-xs text-muted-foreground">{creationLabels(props.store).project.settings.permissionsLoading}</Text>}</>;
}

export function OwnerSection(props: Props) {
  const editor = props.editor;
  const labels=()=>creationLabels(props.store).project.settings;
  const open = signal(false);
  const target = signal("");
  const error = signal("");
  const recipient = () => editor.access().candidates.find(m => m.userId === target());
  function transfer() {
    const user = recipient();
    if (!user || props.busy) return;
    void props.run(async () => {
      error.set("");
      try { await editor.transfer(user.userId); open.set(false); }
      catch (err) { error.set(String(err)); }
    });
  }
  return <View class="border-t border-divider pt-4 gap-2">
    <Text class={SECTION_LABEL}>{labels().ownerHeading}</Text>
    {!editor.roster() ? <ProjectAccessStatus store={props.store} editor={editor}/> :
      <Text class="text-sm text-foreground">{editor.access().owners.map(m => m.displayName).join(", ") || labels().ownerUnknown}</Text>}
    {editor.access().canTransfer ? <Button testID="project-transfer" class={smallButton + " self-start"}
      onPress={() => { target.set(""); error.set(""); open.set(true); }} disabled={props.busy || !editor.access().candidates.length}>
      <Text class="text-xs text-foreground">{labels().transferLead}</Text>
    </Button> : null}
    {open() ? <Dialog open class="m-auto w-[448px] max-w-[90%] p-5 gap-4 bg-background rounded-xl shadow-lg"
      backdropClass="bg-black/50" accessibilityLabel={labels().transferLead} onOpenChange={e => { if (!e.open && !props.busy) open.set(false); }}>
      <Text class="text-base font-semibold text-foreground">{labels().transferLead}</Text>
      <Text class="text-sm text-muted-foreground">{labels().transferConfirm}</Text>
      <Menu placement="bottom" align="start" popupClass={MENU_POPUP_CLASS + " w-64"}
        trigger={<Button testID="new-owner" accessibilityLabel={labels().transferRecipient} disabled={props.busy} class={field + " flex-row items-center justify-between"}>
          <Text class="text-sm text-foreground">{recipient()?.displayName ?? labels().transferRecipient}</Text><Icon name="chevronDown" size={14}/>
        </Button>}>
        {editor.access().candidates.map(m => <MenuItem testID={"recipient-" + m.userId} class={MENU_ITEM_CLASS} onSelect={() => target.set(m.userId)}>
          <Text class="text-xs text-popover-foreground">{m.displayName}</Text>
        </MenuItem>)}
      </Menu>
      {error() ? <Text class="text-xs text-destructive">{error()}</Text> : null}
      <View class="flex-row justify-end gap-2">
        <Button class={smallButton} disabled={props.busy} onPress={() => open.set(false)}><Text class="text-xs text-foreground">{creationLabels(props.store).project.delete.cancel}</Text></Button>
        <Button class={smallButton} testID="confirm-transfer" disabled={props.busy || !recipient() || !editor.access().canTransfer} onPress={transfer}>
          <Text class="text-xs text-destructive">{labels().transferLead}</Text>
        </Button>
      </View>
    </Dialog> : null}
  </View>;
}

export function ProjectPermissions(props:Props) {
  const editor = props.editor;
  const labels=()=>creationLabels(props.store).project.settings;
  const roles=()=>creationLabels(props.store).pages.members.role;
  const roleName=(role:keyof ReturnType<typeof roles>)=>Object.hasOwn(roles(),role) ? roles()[role] : role;
  const users = () => [...new Set([...editor.access().directory,...editor.access().members].map(m => m.userId))];
  return <>{!editor.roster() ? <ProjectAccessStatus store={props.store} editor={editor}/> : <View accessibilityLabel={labels().permissionUsersAria}>
    {users().map(userId => {
      const inherited = editor.access().directory.find(m => m.userId === userId);
      const explicit = editor.access().members.find(m => m.userId === userId);
      const user = (explicit ?? inherited)!;
      const inherit = inherited ? labels().inheritRole.replace("{{role}}",()=>roleName(inherited.role)) : labels().removeOverride;
      const options = inherited ? ["inherit","admin","member","viewer"] as const : ["inherit"] as const;
      return <View class="flex-row py-2 gap-2 items-center border-b border-divider">
        <Text class="text-sm text-foreground flex-1">{user.displayName}</Text>
        {!editor.access().canManage || user.role === "owner" ?
          <Text class="text-xs text-muted-foreground">{roleName(user.role)}</Text> :
          <Menu placement="bottom" align="end" popupClass={MENU_POPUP_CLASS + " w-52"}
            trigger={<Button testID={"project-role-" + userId} accessibilityLabel={labels().roleAria.replace("{{name}}",()=>user.displayName)}
              class={field + " flex-row items-center gap-2"} disabled={props.busy}>
              <Text class="text-xs text-foreground">{explicit ? roleName(explicit.role) : inherit}</Text><Icon name="chevronDown" size={12}/>
            </Button>}>
            {options.map(r => <MenuItem class={MENU_ITEM_CLASS} testID={"role-" + r}
              onSelect={() => void props.run(() => editor.setRole(userId,r === "inherit" ? undefined : r))}>
              <Text class="text-xs text-popover-foreground">{r === "inherit" ? inherit : roleName(r)}</Text>
            </MenuItem>)}
          </Menu>}
      </View>;
    })}
  </View>}</>;
}
