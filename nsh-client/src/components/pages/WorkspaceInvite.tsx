import { cleanup, Clipboard, effect, localeSettings, signal, Text, untracked, View } from "nsh";
import { Button, Menu, MenuItem, Tooltip } from "nsh/base";
import { Input } from "../../ui/Input";
import type { RedeemableRole } from "../../../../packages/protocol/src/relay";
import { expiresInWords } from "../../../../packages/client/src/components/workspace/expiry";
import { workspaceInviteLink, workspaceWebInviteLink } from "../../../../packages/client/src/relay/invite";
import { signin } from "../../../../packages/client/src/i18n/catalogs/en/signin";
import { workspace } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { connection } from "../../../../packages/client/src/i18n/catalogs/en/connection";
import { connection as ja } from "../../../../packages/client/src/i18n/catalogs/ja/connection";
import { connection as zh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/connection";
import { resolveLocale } from "../../../../packages/client/src/i18n/locale";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS, TOOLTIP_CLASS } from "../../ui/tokens";
import { field, smallButton } from "./NewProjectPage";

export function CopyField(props:{label:string;value:string;write?:typeof Clipboard.writeText|null;testID?:string}) {
  const labels=workspace.copyField;
  const t=signin.recoveryStep;
  const feedback=signal<{value:string;text:string}|null>(null);
  const current=()=>feedback()?.value===props.value?feedback()?.text:"";
  let attempt = 0;
  cleanup(()=>{attempt++;});
  async function copy() {
    const value = props.value;
    const ticket = ++attempt;
    feedback.set(null);
    const show=(text:string)=>{
      if (ticket===attempt && value===props.value) feedback.set({value,text});
    };
    try {
      if (props.write===null || (!props.write && !Clipboard?.writeText)) return show(t.copyUnavailable);
      const result=await (props.write?props.write(value):Clipboard.writeText(value));
      show(result==="written"?t.copied:result==="requested"?"copy requested":t.copyFailed);
    } catch { show(t.copyFailed); }
  }
  return <View class="gap-1">
    <View class="flex-row items-center justify-between gap-2">
      <Text class="text-xs text-foreground font-medium">{props.label}</Text>
      {current()===t.copyFailed || current()===t.copyUnavailable?
        <Text role="alert" class="text-xs text-destructive">{current()}</Text>:
        <Text accessibilityLiveRegion="polite" class="text-xs text-muted-foreground">{current()}</Text>}
    </View>
    <View class="flex-row items-center gap-1">
      <View selectable class="flex-1 bg-accent rounded-md px-2 py-1.5"><Text accessibilityLabel={props.label}
        class="font-mono text-xs text-foreground">{props.value}</Text></View>
      <Button testID={props.testID} class={smallButton+" flex-row gap-2 items-center"}
        accessibilityLabel={labels.copyAria.replace("{{label}}",()=>props.label)} onPress={()=>void copy()}>
        <Icon name="copy" size={14}/><Text class="text-xs text-foreground">{labels.copy}</Text>
      </Button>
    </View>
  </View>;
}

const offlineLabels={en:connection,ja,"zh-CN":zh};
const restricted="Only the workspace owner and admins can invite people.";

export function WorkspaceInvite(props:{store:KaxStore;canManage:boolean}) {
  return <View class="gap-4">
    <Text class="text-xs text-muted-foreground">Send them the link or the code. Once they have signed in to this server, they paste it into + → Join on the left rail and land in this workspace.</Text>
    {/* Remount on access changes to discard the previous manager's codes and drafts. */}
    {props.canManage?<InviteForm store={props.store} manage/>:<InviteForm store={props.store} manage={false}/>}
  </View>;
}

function InviteForm(props:{store:KaxStore;manage:boolean}) {
  const store = props.store;
  const manager = untracked(store.inviteManager);
  cleanup(manager.close);
  effect(()=>{if (props.manage && manager.live()) untracked(manager.load);});
  const single = signal<RedeemableRole>("member");
  const reusable = signal<RedeemableRole>("member");
  const addressed = signal<RedeemableRole>("member");
  const uses = signal("10");
  const days = signal("7");
  const email = signal("");
  const notice = signal("");
  const disabled = () => !props.manage || manager.busy() || !manager.live();
  const reason=()=>!props.manage?restricted:manager.live()?undefined:
    offlineLabels[resolveLocale(store.settings().locale,localeSettings().languages)].relayOffline.controlTooltip;
  const invite = manager.invite;
  const validLimit = () => /^\d+$/.test(uses()) && Number(uses()) <= 2147483647 &&
    /^\d+$/.test(days()) && Number(days()) >= 1 && Number(days()) <= 30;
  function failure(...kinds:string[]) {
    return manager.error() && kinds.includes(manager.failing() ?? "") ?
      <Text role="alert" class="text-xs text-destructive">{manager.error()}</Text> : null;
  }
  function role(id:string, pick:typeof single) {
    return <Menu placement="bottom" align="start" popupClass={MENU_POPUP_CLASS+" w-40"}
      trigger={<Button testID={id+"-role"} accessibilityLabel={id==="single"?"invite role":id==="email"?"addressed invite role":"reusable invite role"} class={field+" flex-row items-center gap-2"}
        disabled={disabled()}><Text class="text-xs text-foreground">{pick()}</Text><Icon name="chevronDown" size={12}/></Button>}>
      {(["admin","member","viewer"] as const).map(r=><MenuItem testID={id+"-"+r} class={MENU_ITEM_CLASS} onSelect={()=>pick.set(r)}>
        <Text class="text-xs text-popover-foreground">{r}</Text>
      </MenuItem>)}
    </Menu>;
  }
  function action(id:string, label:string, run:()=>unknown, blocked=false) {
    return <Button testID={id} class={smallButton+" self-start"} disabled={disabled() || blocked}
      onPress={()=>void run()}><Text class="text-xs text-foreground">{label}</Text></Button>;
  }
  async function send() {
    if (!email().trim()) return;
    notice.set("");
    const to=email().trim();
    const sent=await manager.write({kind:"email",email:to,role:addressed()});
    if (sent && typeof sent!=="boolean") {
      notice.set("Invited "+(sent.invitedUserDisplayName || to)+" as "+sent.role+".");
      email.set("");
    }
  }
  return <View class="gap-4">
    <View class="gap-2">
      <Text class="text-xs text-foreground">Role</Text>
      <View class="self-start" tooltip={props.manage && reason()?<Tooltip class={TOOLTIP_CLASS}>
        <Text class="text-xs text-popover-foreground">{reason()}</Text></Tooltip>:undefined}>
        {role("single",single)}
      </View>
      <Text class="text-xs text-muted-foreground">A workspace has one owner, so an invite cannot grant it.</Text>
      <View class="self-start" tooltip={reason()?<Tooltip class={TOOLTIP_CLASS}>
        <Text class="text-xs text-popover-foreground">{reason()}</Text></Tooltip>:undefined}>
        {action("invite-create",invite()?"Create another invite":"Create invite",()=>manager.write({kind:"single",role:single()}))}
      </View>
    </View>
    {!props.manage?<Text class="text-xs text-muted-foreground">{restricted+" Ask one of them for a link."}</Text>:<>
    {!manager.live() ? <Text class="text-xs text-warn">Reconnect to manage invitations.</Text> : null}
    {manager.loadError() ? <View class="gap-1">
      <Text class="text-xs text-destructive">{manager.loadError()}</Text>
      {action("invite-retry","Retry",manager.load)}
    </View> : null}
    {failure("single")}
    {invite() ? <View class="gap-3 bg-background rounded-md p-3">
      <CopyField label="invite code" value={invite()!.code}/>
      {manager.url?<CopyField label="invite link" value={workspaceInviteLink(manager.url,invite()!.code)}/>:null}
      {manager.url?<CopyField label="web invite link" value={workspaceWebInviteLink(manager.url,invite()!.code)}/>:null}
      <Button class="self-start" tooltip={<Tooltip class={TOOLTIP_CLASS}>
        <Text class="text-xs text-popover-foreground">{invite()!.expiresAt}</Text></Tooltip>}>
        <Text class="text-xs text-muted-foreground">{invite()!.role+" · single use · "+expiresInWords(invite()!.expiresAt,Date.now())}</Text>
      </Button>
    </View> : null}
    <View class="border-t border-divider pt-4 gap-2">
      <Text class="text-sm font-medium text-foreground">Reusable invite links</Text>
      <Text class="text-xs text-muted-foreground">Shareable HTTPS links with a use cap, expiry (up to 30 days), and revocation.</Text>
      <View class="flex-row flex-wrap items-end gap-2">
        <View class="gap-1"><Text class="text-xs text-foreground">Role</Text>{role("reusable",reusable)}</View>
        <View class="gap-1"><Text class="text-xs text-foreground">Max uses (0 = unlimited)</Text>
          <Input accessibilityLabel="Max uses" class={field+" w-24"} value={uses()} disabled={disabled()}
            onChange={e=>uses.set(e.value)}/></View>
        <View class="gap-1"><Text class="text-xs text-foreground">Expires (days)</Text>
          <Input accessibilityLabel="Expires (days)" class={field+" w-20"} value={days()} disabled={disabled()}
            onChange={e=>days.set(e.value)}/></View>
      </View>
      {!validLimit() ? <Text class="text-xs text-destructive">Enter a whole number of uses (0–2147483647) and 1–30 days.</Text> : null}
      {action("invite-link-create","Create link",()=>manager.write({kind:"reusable",role:reusable(),
        uses:Number(uses()),days:Number(days())}),!validLimit())}
      {failure("reusable","revoke")}
      {manager.links().map(link=><View class="border border-divider rounded-md p-2 gap-2">
        <View class="flex-row gap-1 items-center">
          <Text class="text-xs text-foreground flex-1">{link.role+" · "+link.useCount+(link.maxUses?"/"+link.maxUses:"")+
            " uses · "+(link.revokedAt?"revoked":expiresInWords(link.expiresAt,Date.now()))}</Text>
          {!link.revokedAt ? action("invite-revoke-"+link.id,"Revoke",()=>manager.write({kind:"revoke",link:link.id})) : null}
        </View>
        {!link.revokedAt ? <CopyField label={manager.url?"reusable invite link":"invite code"} value={manager.url?workspaceWebInviteLink(manager.url,link.code):link.code}/> : null}
        {link.redemptions?.length ? <Text class="text-xs text-muted-foreground">{"Redeemed by: "+
          link.redemptions.map(r=>r.displayName || r.userId).join(", ")}</Text> : null}
      </View>)}
    </View>
    <View class="border-t border-divider pt-4 gap-2">
      <Text class="text-sm font-medium text-foreground">Invite by email</Text>
      <Text class="text-xs text-muted-foreground">Send a direct invitation to an existing account on this server. They will see it under + → Join.</Text>
      <View class="flex-row flex-wrap gap-2">
        <Input testID="invite-email" accessibilityLabel="invitee email" placeholder="teammate@example.com" class={field+" flex-1 min-w-32"} value={email()}
          disabled={disabled()} onChange={e=>{notice.set("");email.set(e.value);}} onSubmit={()=>void send()}/>
        {role("email",addressed)}
        {action("invite-send","Send invitation",send,!email().trim())}
      </View>
      {notice() ? <Text class="text-xs text-muted-foreground">{notice()}</Text> : null}
      {failure("email")}
      {manager.pending().length ? <Text class="text-xs text-muted-foreground">Pending invitations</Text> : null}
      {manager.pending().map(item=><View class="flex-row p-2 border border-divider rounded-md">
        <Text class="text-xs text-foreground flex-1">{item.invitedUserDisplayName || item.invitedUserId}</Text>
        <Text class="text-xs text-muted-foreground">{item.role}</Text>
      </View>)}
    </View>
    {manager.requests().length ? <View class="border-t border-divider pt-4 gap-2">
      <Text class="text-sm font-medium text-foreground">Join requests</Text>
      <Text class="text-xs text-muted-foreground">Approved join requests always add the requester as a viewer.</Text>
      {failure("approve","deny")}
      {manager.requests().map(item=><View class="gap-1 p-2 border border-divider rounded-md">
        <Text class="text-sm text-foreground">{item.displayName || item.userId}</Text>
        {item.message ? <Text class="text-xs text-muted-foreground">{item.message}</Text> : null}
        <View class="flex-row gap-2">
          {action("approve-"+item.userId,"Approve (viewer)",()=>manager.write({kind:"approve",user:item.userId}))}
          {action("deny-"+item.userId,"Deny",()=>manager.write({kind:"deny",user:item.userId}))}
        </View>
      </View>)}
    </View> : null}
    </>}
  </View>;
}
