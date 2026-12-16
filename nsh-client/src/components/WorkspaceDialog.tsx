import { cleanup, effect, keymap, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Button, Dialog } from "nsh/base";
import { Input } from "../ui/Input";
import { sidebarCatalog } from "../locale";
import { classifyWorkspaceSecret, parseWorkspaceInvite } from "../../../packages/client/src/relay/invite";
import { duplicateOf, normalizeName } from "../../../packages/client/src/components/workspace/duplicateOf";
import { PublicWorkspaceSummary, WorkspaceInvitationInfo } from "../../../packages/protocol/src/relay";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { ICON_BTN_24 } from "../ui/tokens";

const button="h-8 px-3 justify-center rounded-md bg-accent hover:bg-row-selected disabled:opacity-40";
const submit=button+" self-end bg-primary hover:bg-primary/90";
const field="h-9 px-3 text-sm text-foreground rounded-md border border-input";
const muted="text-xs text-muted-foreground";
const label="text-xs font-medium text-foreground";

export function WorkspaceDialog(props:{store:KaxStore;close:()=>void}) {
  const store=props.store;
  const copy=()=>sidebarCatalog(store.settings().locale);
  const t=()=>copy().project.workspaceDialog;
  const server=untracked(store.workspaceAdmission);
  // Discard a stale server context, including the old code and invitations.
  const openedConnected=untracked(server.current);
  effect(()=>{
    if (openedConnected && (!server.current() || store.relayState()!=="connected")) props.close();
  });
  const busy=store.workspaceRequest;
  const join=signal(false);
  const name=signal("");
  const mode=signal<"trusted"|"private">("trusted");
  const code=signal("");
  const needsConsent=signal(false);
  const consent=signal(false);
  const error=signal("");
  const offers=signal<WorkspaceInvitationInfo[]>([]);
  const discover=signal<PublicWorkspaceSummary[]>([]);
  const requested=signal<string[]>([]);
  const focus=signal<"tabs"|"trust"|null>(null);
  const tabs:Partial<Record<"create"|"join",ViewRef>>={};
  const radios:Partial<Record<"trusted"|"private",ViewRef>>={};
  function selectTab(next:boolean) {
    if (busy()) return;
    switchTab(next);
    focus.set("tabs");
    tabs[next?"join":"create"]?.focus();
  }
  function selectMode(next:"trusted"|"private") {
    if (busy()) return;
    mode.set(next);
    focus.set("trust");
    radios[next]?.focus();
  }
  effect(()=>{
    if (!server.current() || (focus()==="trust" && join())) {
      focus.set(null);
      return;
    }
    if (!focus() || busy()) return;
    if (focus()==="tabs") {
      const toggle=()=>selectTab(!join());
      return keymap.bind({left:toggle,right:toggle,home:()=>selectTab(false),end:()=>selectTab(true)},
        {when:"notEditing",forFocus:true});
    }
    const toggle=()=>selectMode(mode()==="private"?"trusted":"private");
    return keymap.bind({up:toggle,down:toggle,left:toggle,right:toggle},{when:"notEditing",forFocus:true});
  });
  const clash=()=>duplicateOf(name(),store.shared.workspaces());
  const available=()=>discover().filter(w=>!store.shared.workspaces().some(row=>row.workspaceId===w.workspaceId));
  let mounted=true;
  let generation=0;
  cleanup(()=>{mounted=false;});
  function switchTab(next:boolean) {
    if (busy() || join()===next) return;
    join.set(next);
    consent.set(false);
    error.set("");
    const ticket=++generation;
    if (!next) return;
    const valid=()=>mounted && generation===ticket && server.current();
    // Older servers may support code redemption without discovery or inbox routes.
    void server.run({kind:"invitations"}).then(rows=>{
      if (valid()) offers.set(WorkspaceInvitationInfo.array().parse(rows).filter(i=>i.status==="pending"));
    }).catch(()=>{});
    void server.run({kind:"public"}).then(rows=>{
      if (valid()) discover.set(PublicWorkspaceSummary.array().parse(rows));
    }).catch(()=>{});
  }
  async function run(action:Parameters<typeof server.run>[0],unknownShape=false) {
    if (!mounted || !server.current() || busy()) return;
    error.set("");
    try {
      try {
        await server.run(action);
      } catch (first) {
        // A network error can mean the invitation was consumed but the reply was lost.
        const reason=first instanceof Error?first.message:String(first);
        if (!unknownShape || action.kind!=="consume" || !mounted || !server.current() ||
            !reason.endsWith("invalid invite (HTTP 400)")) throw first;
        await server.run({kind:"machine",key:action.code,trust:false});
      }
      if (!mounted || !server.current()) return;
      if (action.kind==="decline") offers.update(rows=>rows.filter(i=>i.id!==action.id));
      else if (action.kind==="request") requested.update(ids=>[...ids,action.id]);
      else props.close();
    } catch (err) {
      if (mounted && server.current()) {
        const message=err instanceof Error?err.message:String(err);
        if ((action.kind==="machine" || unknownShape) && message.includes("trusted workspace requires consent")) needsConsent.set(true);
        error.set(message);
      }
    }
  }
  function create() {
    if (normalizeName(name()) && !clash()) void run({kind:"create",name:name().trim(),trustMode:mode()});
  }
  function redeem() {
    if (busy() || !code().trim() || (needsConsent() && !consent())) return;
    const parsed=parseWorkspaceInvite(code());
    if ("problem" in parsed) return error.set(parsed.problem);
    if (parsed.relayUrl && parsed.relayUrl!==new URL(server.url!).origin) return error.set("That invite is for "+parsed.relayUrl+". Join that server first.");
    const shape=parsed.kind ?? classifyWorkspaceSecret(parsed.code);
    if (shape==="authKey" || needsConsent())
      return void run({kind:"machine",key:parsed.code,trust:needsConsent() && consent()});
    void run({kind:"consume",code:parsed.code},shape==="unknown");
  }
  const host=()=>{try{return new URL(server.url!).host;}catch{return "";}};
  return <Dialog open accessibilityLabel={t().title} backdropClass="bg-black/50" onOpenChange={e=>{if (!e.open) props.close();}}
    class="m-auto w-[460px] max-w-[94%] max-h-[90%] bg-background border border-border rounded-xl overflow-hidden">
    <View class="flex-row px-5 py-4 items-center border-b border-divider">
      <View class="flex-1 gap-1">
        <Text class="text-base text-foreground font-semibold">{t().title}</Text>
        {server.current()?<Text class={muted}>{t().onHost.replace("{{host}}",host)}</Text>:null}
      </View>
      <Button testID="admission-close" class={ICON_BTN_24} accessibilityLabel={copy().workspace.pluginTab.close} onPress={props.close}><Icon name="x" size={14}/></Button>
    </View>
    {!server.current()?<View class="gap-3 p-6 items-center">
      <Text class={muted}>{t().noServer}</Text>
      <Button class={button} onPress={()=>{props.close();store.reloadRelayAccounts();store.openSettings("account");}}>
        <Text class={label}>{t().joinServerCta}</Text>
      </Button>
    </View>:<Scroll class="shrink" contentClass="gap-3 p-5">
      <View class="flex-row bg-accent p-1 rounded-md gap-1" role="tablist" accessibilityLabel={t().tabsAria}
        onFocusIn={()=>focus.set("tabs")} onFocusOut={()=>{if(focus()==="tabs") focus.set(null);}}>
        {[false,true].map(next=><Button testID={next?"admission-tab-join":"admission-tab-create"} role="tab"
          ref={node=>{tabs[next?"join":"create"]=node;}} focusable={join()===next}
          class={"flex-1 h-8 items-center justify-center rounded-md "+(join()===next?"bg-background":"hover:bg-row-selected")}
          selected={join()===next} disabled={busy()} onPress={()=>selectTab(next)}>
          <Text class={label}>{next?t().joinTab:t().createTab}</Text>
        </Button>)}
      </View>
      {error()?<Text testID="admission-error" role="alert" class="text-xs text-destructive">{error()}</Text>:null}
      {!join()?<>
        <Text class={label}>{t().nameLabel}</Text>
        <Input testID="admission-name" class={field} accessibilityLabel={t().nameAria} disabled={busy()} value={name()}
          onChange={e=>{name.set(e.value);error.set("");}} onSubmit={create}/>
        <View role="radiogroup" accessibilityLabel={t().trustAria} class="gap-1.5"
          onFocusIn={()=>focus.set("trust")} onFocusOut={()=>{if(focus()==="trust") focus.set(null);}}>
        <Text class={label}>{t().trustLabel}</Text>
        {(["trusted","private"] as const).map(v=><Button testID={"admission-"+v}
          role="radio" accessibilityState={{checked:mode()===v}} focusable={mode()===v} ref={node=>{radios[v]=node;}}
          class="flex-row items-start gap-2 py-1" disabled={busy()} onPress={()=>selectMode(v)}>
          <View class="h-4 w-4 rounded-full border border-input justify-center items-center">
            {mode()===v?<View class="w-2.5 h-2.5 rounded-full bg-primary"/>:null}
          </View>
          <View class="flex-1 gap-1">
            <Text class={label}>{v==="trusted"?t().trustTrusted:t().trustPrivate}</Text>
            <Text class={muted}>{v==="trusted"?t().trustTrustedHint:t().trustPrivateHint}</Text>
          </View>
        </Button>)}
        </View>
        {clash()?<Text role="alert" class="text-xs text-destructive">{t().duplicateName.replace("{{name}}",()=>clash()!.name)}</Text>:null}
        <Button testID="admission-create" class={submit} disabled={busy() || !normalizeName(name()) || !!clash()}
          accessibilityState={{busy:busy()}} onPress={create}><Text class="text-xs text-primary-foreground">{t().createCta}</Text></Button>
      </>:<>
        <Text class={label}>{t().inviteLabel}</Text>
        <Input testID="admission-code" class={field} accessibilityLabel={t().inviteAria} value={code()} disabled={busy()}
          onChange={e=>{code.set(e.value);error.set("");needsConsent.set(false);consent.set(false);}} onSubmit={redeem}/>
        <Text class={muted}>{t().inviteHint}</Text>
        {needsConsent()?<Button testID="key-consent" role="checkbox" accessibilityLabel={t().trustedConsentLabel}
          accessibilityState={{checked:consent()}} disabled={busy()} class="flex-row gap-2 items-start border border-border rounded-md p-2"
          onPress={()=>consent.set(!consent())}>
          <Icon name={consent()?"check":"square"} size={16}/>
          <Text class={"flex-1 "+muted}>{t().trustedConsentLabel}</Text>
        </Button>:null}
        <Button testID="admission-join" class={submit} disabled={busy() || !code().trim() || (needsConsent() && !consent())} accessibilityState={{busy:busy()}}
          onPress={redeem}><Text class="text-xs text-primary-foreground">{t().joinCta}</Text></Button>
        {offers().length?<Text class={label}>{t().pendingInvitationsHeading}</Text>:null}
        {offers().map(inv=><View class="flex-row items-center gap-2 border border-border rounded-md p-2">
          <View class="flex-1 gap-1">
            <Text class={label}>{inv.workspaceName}</Text>
            <Text class={muted}>{t().invitationMeta.replace("{{role}}",inv.role).replace("{{inviter}}",()=>inv.invitedByDisplayName || inv.invitedByUserId)}</Text>
          </View>
          <Button class={button} testID={"accept-"+inv.id} disabled={busy()} onPress={()=>void run({kind:"accept",id:inv.id})}><Text class={label}>{t().acceptInvitation}</Text></Button>
          <Button class={button} testID={"decline-"+inv.id} disabled={busy()} onPress={()=>void run({kind:"decline",id:inv.id})}><Text class={label}>{t().declineInvitation}</Text></Button>
        </View>)}
        {available().length?<Text class={label}>{t().publicWorkspacesHeading}</Text>:null}
        {available().map(ws=><View class="flex-row items-center gap-2 border border-border rounded-md p-2">
          <View class="flex-1 gap-1">
            <Text class={label}>{ws.name}</Text>
            {ws.description?<Text class={muted}>{ws.description}</Text>:null}
            <Text class={muted}>{ws.memberCount===1?t().memberCountOne:t().memberCount.replace("{{count}}",String(ws.memberCount))}</Text>
          </View>
          <Button testID={"request-"+ws.workspaceId} class={button} disabled={busy() || requested().includes(ws.workspaceId)}
            onPress={()=>void run({kind:"request",id:ws.workspaceId})}>
            <Text class={label}>{requested().includes(ws.workspaceId)?t().requested:t().requestToJoin}</Text>
          </Button>
        </View>)}
      </>}
    </Scroll>}
  </Dialog>;
}
