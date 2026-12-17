import { cleanup, effect, signal, Text, untracked, View } from "nsh";
import { Button, Menu, MenuItem, Tooltip } from "nsh/base";
import type { RedeemableRole, WorkspaceRole } from "../../../../packages/protocol/src/relay";
import { workspace } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import type { KaxStore } from "../../store";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS, TOOLTIP_CLASS } from "../../ui/tokens";
import { Icon } from "../../ui/icons";
import { field, smallButton } from "./NewProjectPage";
import { DirectoryProfile } from "../ViewerCard";

const t = workspace.members;
const roles = workspace.roles;
const can:Record<WorkspaceRole,string> = {
  owner:roles.everything, admin:[roles.rename, roles.invite, roles.manageMembers].join(", "),
  member:roles.startSessions, viewer:roles.readOnly,
};
const hint = (text:string) => <Tooltip class={TOOLTIP_CLASS}>
  <Text class="text-xs text-popover-foreground">{text}</Text>
</Tooltip>;

export function WorkspaceMembers(props:{store:KaxStore}) {
  const store = props.store;
  const list = untracked(store.workspaceMembers);
  const selected = signal("");
  const addRole = signal<RedeemableRole>("member");
  const candidate = () => list.candidates().find(person=>person.userId===selected());
  const locked = () => list.busy() || !list.manage();
  cleanup(list.close);
  effect(()=>{
    list.manage();
    untracked(()=>{if (!list.busy()) void list.load();});
  });
  effect(()=>{
    store.remoteMachines();
    untracked(()=>void list.reach());
  });
  function role(id:string, value:()=>RedeemableRole, name:string, choose:(role:RedeemableRole)=>void) {
    return <Menu placement="bottom" align="end" popupClass={MENU_POPUP_CLASS+" w-36"}
      trigger={<Button testID={id} accessibilityLabel={name} disabled={locked()} class={field+" flex-row items-center gap-1"}
        tooltip={list.manage()?undefined:hint(t.roleRefused)}>
        <Text class="text-xs text-foreground">{t.role[value()]}</Text><Icon name="chevronDown" size={12}/>
      </Button>}>
      {(["admin","member","viewer"] as const).map(r=><MenuItem class={MENU_ITEM_CLASS} testID={id+"-assign-"+r}
        onSelect={()=>{if (!locked()) choose(r);}}>
        <Text class="text-xs text-popover-foreground">{t.role[r]}</Text>
      </MenuItem>)}
    </Menu>;
  }
  const retry = () => <Button class={smallButton+" self-start"} disabled={list.busy()} onPress={()=>void list.load()}>
    <Text class="text-xs text-foreground">{t.retry}</Text>
  </Button>;
  return <View class="gap-3">
    {!list.manage() ? <Text class="text-xs text-muted-foreground">{t.readOnlyNote}</Text> : null}
    {list.access()?.notOwned ? <Text class="text-xs text-muted-foreground">{list.access()?.notOwned===1 ?
      t.machinesUnknown_one : t.machinesUnknown_other.replace("{{count}}",String(list.access()?.notOwned))}</Text> : null}
    {list.access()?.unreadable ? <Text class="text-xs text-muted-foreground">{list.access()?.unreadable===1 ?
      t.machinesUnreadable_one : t.machinesUnreadable_other.replace("{{count}}",String(list.access()?.unreadable))}</Text> : null}
    {list.failure() ? <View class="gap-1"><Text class="text-xs text-destructive">{list.failure()}</Text>{retry()}</View>
      : !list.rows()?.length ? <Text class="text-sm text-muted-foreground">{list.rows()?t.empty:t.loading}</Text> : null}
    {list.rows()?.map(member=><View class="gap-2 py-2 border-b border-divider">
      <View class="flex-row items-center flex-wrap gap-2">
        <View class="flex-1 min-w-24">
          <DirectoryProfile store={store} userId={member.userId} name={member.displayName}
            suffix={list.user===member.userId?" · "+t.you:""}/>
          <Button class="self-start" tooltip={hint(member.createdAt)}>
            <Text class="text-[11px] text-muted-foreground">{t.joined.replace("{{date}}",member.createdAt.slice(0,10))}</Text>
          </Button>
        </View>
        {member.role==="owner" ? <Text class="text-xs text-muted-foreground">{t.role.owner}</Text> :
          <View class="flex-row gap-2 items-center">
            {role("member-role-"+member.userId,()=>member.role as RedeemableRole,
              t.roleAria.replace("{{name}}",member.displayName),r=>void list.change(member.userId,r))}
            <Button testID={"remove-member-"+member.userId} class={smallButton}
              accessibilityLabel={t.removeAria.replace("{{name}}",member.displayName)} disabled={locked()}
              tooltip={list.manage()?undefined:hint(t.removeRefused)} onPress={()=>void list.change(member.userId,null)}>
              <Text class="text-xs text-destructive">{t.remove}</Text>
            </Button>
          </View>}
      </View>
      <Text class="text-xs text-muted-foreground">{t.can+": "+(can[member.role] ?? "")}</Text>
      {list.access()?.readable ? <Text class="text-xs text-muted-foreground">{t.machines+": "+
        (list.access()?.users.get(member.userId)?.join(", ") || t.machinesNone)}</Text> : null}
    </View>)}
    {list.manage() && list.rows() ? <View class="gap-2">
      <Text class="text-sm font-medium text-foreground">{t.addHeading}</Text>
      {list.directoryError() ? <View class="gap-1">
        <Text class="text-xs text-destructive">{t.directoryFailed}</Text>{retry()}
      </View> : !list.candidates().length ?
        <Text class="text-xs text-muted-foreground">{list.directory()?t.addNobody:t.directoryLoading}</Text> :
        <View class="flex-row flex-wrap items-center gap-2">
          <Menu placement="bottom" align="start" popupClass={MENU_POPUP_CLASS+" w-52"}
            trigger={<Button testID="add-member-who" disabled={locked()} accessibilityLabel={t.addWhoAria}
              class={field+" flex-1 min-w-32 flex-row justify-between items-center"}>
              <Text class="text-xs text-foreground truncate flex-1">{candidate()?.displayName ?? t.addWhoPlaceholder}</Text>
              <Icon name="chevronDown" size={12}/>
            </Button>}>
            {list.candidates().map(person=><MenuItem testID={"member-choice-"+person.userId} class={MENU_ITEM_CLASS}
              onSelect={()=>selected.set(person.userId)}><Text class="text-xs text-popover-foreground">{person.displayName}</Text></MenuItem>)}
          </Menu>
          {role("add-member-role",addRole,t.addRoleAria,r=>addRole.set(r))}
          <Button testID="workspace-add-member" disabled={locked() || !candidate()} class={smallButton}
            onPress={()=>void list.change(selected(),addRole(),true).then(()=>{if (!list.failure()) selected.set("");})}>
            <Text class="text-xs text-foreground">{t.add}</Text>
          </Button>
        </View>}
    </View> : null}
  </View>;
}
