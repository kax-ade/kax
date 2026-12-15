import { cleanup, Text, untracked, View } from "nsh";
import { Button, Menu, MenuItem, Switch } from "nsh/base";
import { machine } from "../../../packages/client/src/i18n/catalogs/en/machine";
import type { MachinePermissionSetting, WorkspaceRole } from "../../../packages/protocol/src/relay";
import type { KaxStore } from "../store";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS } from "../ui/tokens";
import { Icon } from "../ui/icons";
import { DirectoryProfile } from "./ViewerCard";

const t = machine.permissions;
const sharing = machine.sharing;
const labels:Record<WorkspaceRole,string> = {
  owner:t.roleOwner,admin:t.roleAdmin,member:t.roleMember,viewer:t.roleViewer,
};

export function LocalPermissions() {
  return <View class="gap-3">
    <Text class="text-sm text-muted-foreground">{t.localOwnerLead}</Text>
    <Text class="text-xs text-foreground">{t.peopleHeading}</Text>
    <View class="flex-row items-center p-3 rounded-md bg-accent gap-2">
      <Text class="flex-1 text-sm text-foreground">You</Text>
      <Text class="text-xs text-muted-foreground">{t.roleOwner}</Text>
      <Text class="text-xs text-foreground">{t.fullAccess}</Text>
    </View>
  </View>;
}

export function MachinePermissions(props:{store:KaxStore}) {
  const editor = untracked(props.store.grantEditor);
  const name = () => props.store.machineSettingsTarget()?.machineName ?? "";
  const report = editor.report;
  cleanup(editor.close);
  untracked(()=>void editor.load());
  function choice(id:string,description:string,current:MachinePermissionSetting,person:boolean,
    change:(permission:MachinePermissionSetting)=>void) {
    const values:MachinePermissionSetting[] = person?["inherit","none","read","write"]:["none","read","write"];
    return <Menu placement="bottom" align="end" popupClass={MENU_POPUP_CLASS+" w-36"}
      trigger={<Button testID={id} class="flex-row items-center justify-between gap-2 px-2 h-8 rounded-md bg-muted disabled:opacity-50"
        accessibilityLabel={description} disabled={editor.locked() || (!person && !report()?.workspaceId)}>
        <Text class="text-xs text-foreground">{t[current]}</Text><Icon name="chevronDown" size={12}/>
      </Button>}>
      {values.map(value=><MenuItem testID={id+"-"+value} class={MENU_ITEM_CLASS} onSelect={()=>change(value)}>
        <Text class="text-xs text-popover-foreground">{t[value]}</Text>
      </MenuItem>)}
    </Menu>;
  }
  return <View class="gap-3">
    {!editor.live() ? <Text class="text-xs text-muted-foreground">Reconnect to the selected server to manage permissions.</Text>
      : editor.refused() ? <Text class="text-sm text-muted-foreground">{t.notOwner}</Text> : <View class="gap-3">
        {editor.failure() ? <View class="gap-1">
          <Text class="text-xs text-destructive">{(report()?t.saveFailed:t.loadFailed).replace("{{message}}",editor.failure())}</Text>
          <Button disabled={editor.busy()} class="self-start px-3 h-8 justify-center rounded-md bg-muted" onPress={()=>void editor.load()}>
            <Text class="text-xs text-foreground">{report()?"Reload permissions":t.retry}</Text>
          </Button>
        </View> : null}
        {!report() && editor.busy() ? <Text class="text-xs text-muted-foreground">{t.loading}</Text> : null}
        {report() ? <View class="gap-4">
          <Text class="text-sm text-muted-foreground">{t.lead.replace("{{machine}}",name())}</Text>
          {editor.needsSignature()?<Text class="text-xs text-warn">Sharing changes require a verified workspace and, for private workspaces, an owner-signed share list. Use the desktop client with your account root key.</Text>:null}
          <View class="gap-2">
            <View class="flex-row items-center gap-3">
              <Text class="text-sm flex-1 text-foreground font-medium">{sharing.label}</Text>
              <Switch accessibilityLabel={sharing.label} checked={report()!.shared} disabled={editor.locked()}
                trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
                thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
                onChange={e=>void editor.write({shared:e.checked})}/>
            </View>
            <Text class="text-xs text-muted-foreground">{report()!.shared ? sharing.on : sharing.off}</Text>
          </View>
          <View class="gap-2 border-t border-divider pt-3">
            <Text class="text-sm font-medium text-foreground">{t.rolesHeading}</Text>
            <Text class="text-xs text-muted-foreground">{report()!.workspaceId?t.rolesLead:t.rolesNoWorkspace}</Text>
            {(["owner","admin","member","viewer"] as const).map(role=><View class="flex-row items-center gap-2">
              <Text class="text-sm text-foreground flex-1">{labels[role]}</Text>
              {choice("grant-role-"+role,t.roleAria.replace("{{role}}",labels[role]),report()!.roles[role],false,
                value=>{if (value!=="inherit") void editor.write({role,value});})}
            </View>)}
          </View>
          <View class="gap-2 border-t border-divider pt-3">
            <Text class="text-sm font-medium text-foreground">{t.peopleHeading}</Text>
            <Text class="text-xs text-muted-foreground">{t.peopleLead}</Text>
            {report()!.users.length ? report()!.users.map(p=><View class="flex-row items-center gap-2 flex-wrap">
              <View class="flex-1 min-w-24">
                <DirectoryProfile store={props.store} userId={p.userId} name={p.displayName}/>
                <Text class="text-xs text-muted-foreground">{p.workspaceRole?labels[p.workspaceRole]:t.notAMember}</Text>
              </View>
              {choice("grant-user-"+p.userId,t.personAria.replace("{{name}}",p.displayName),p.grant ?? "inherit",true,
                permission=>void editor.write({userId:p.userId,permission}))}
              <Text class="text-xs text-muted-foreground">{t.effective.replace("{{permission}}",t[p.effective])}</Text>
            </View>) : <Text class="text-xs text-muted-foreground">{t.peopleEmpty}</Text>}
            <Text class="text-xs text-muted-foreground">{t.ownerNote}</Text>
          </View>
        </View> : null}
      </View>}
  </View>;
}
