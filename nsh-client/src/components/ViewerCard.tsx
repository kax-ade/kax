import { cleanup, effect, Scroll, signal, Text, View } from "nsh";
import { Face } from "./AccountPicture";
import { Button, Menu, MenuItem, Popover, Tooltip } from "nsh/base";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import type { PresenceViewer } from "../types";
import type { KaxStore } from "../store";
import { Icon, MenuCheck } from "../ui/icons";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS, TOOLTIP_CLASS } from "../ui/tokens";

const t = session.profile;
const labels = session.sessionPanel;
const roles = ["owner","collaborator","observer"] as const;

export function PresenceAvatars(props:{store:KaxStore}) {
  const people = props.store.activeViewers;
  const more = ()=>people().length-3;
  return <View testID="presence-badge" class="flex-row items-center gap-0.5 pl-1"
    accessibilityLabel={labels.viewersAnnounce.replace("{{names}}",()=>people().map(v=>v.name).join(", "))}>
    {people().slice(0,3).map(viewer=><ViewerCard store={props.store} viewer={viewer}/>)}
    {more()>0 ? <Popover placement="bottom" align="end" margin={8}
      popupClass="rounded-lg border border-border bg-popover shadow-md"
      trigger={<Button testID="more-viewers" class="min-w-6 h-6 rounded hover:bg-accent items-center justify-center"
        accessibilityLabel={more()===1?labels.viewersMoreAria_one:labels.viewersMoreAria_other.replace("{{count}}",String(more()))}>
        <Text class="text-muted-foreground text-[11px] font-semibold">{"+"+more()}</Text>
      </Button>}>
      <Scroll class="w-52 max-h-[320px]" contentClass="p-1 gap-0.5">
        {people().slice(3).map(viewer=><ViewerCard store={props.store} viewer={viewer} row/>)}
      </Scroll>
    </Popover> : null}
  </View>;
}

function ViewerCard(props:{store:KaxStore;viewer:PresenceViewer;row?:boolean}) {
  const name = ()=>props.viewer.name || props.viewer.userId;
  const picture=signal("");
  effect(()=>{
    const version=props.viewer.avatar;
    const replacement=props.store.viewerOverride(props.viewer.userId,version);
    picture.set(replacement??"");
    if (replacement!==undefined) return;
    if (!version) return;
    let live=true;
    cleanup(()=>{live=false;});
    void props.store.viewerPicture(props.viewer.userId,version).then(data=>{if (live) picture.set(data);});
  });
  const unverified = ()=>props.store.activeSession()?.origin==="relay" && props.viewer.verified!==true;
  const label = ()=>(unverified() ? t.openCardUnverifiedAria : t.openCardAria).replace("{{name}}",name);
  const role = ()=>roles.find(r=>r===props.viewer.role);
  const owed = ()=>props.store.viewerOwed(props.viewer.userId);
  return <Popover placement="bottom" align="end" margin={8} offset={5}
    popupClass="w-64 rounded-lg border border-border bg-popover p-3 gap-3 shadow-md"
    trigger={<Button testID={"viewer-"+props.viewer.userId} accessibilityLabel={label()}
      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{name()}</Text></Tooltip>}
      class={props.row?"flex-row items-center gap-2 px-1 py-1 rounded hover:bg-row-hover":"w-6 h-6 rounded-full hover:bg-row-hover items-center justify-center"}>
      <View class={"rounded-full items-center justify-center "+(unverified()||props.viewer.role==="observer"?"opacity-60 ":"")+(props.viewer.role==="owner"?"border border-warn":"")}>
        <Face id={props.viewer.userId} name={name()} picture={picture()} size={20} letters={1}/>
      </View>
      {props.row ? <Text class="text-xs text-foreground flex-1 truncate">{name()}</Text>:null}
    </Button>}>
    <View testID="viewer-profile" class="gap-3" accessibilityLabel={label()}>
      <View class="flex-row items-center gap-2.5">
        <Face id={props.viewer.userId} name={name()} picture={picture()} size={36}/>
        <View selectable class="flex-1">
          <Text class="text-sm text-foreground font-medium truncate">{name()}</Text>
          <Text class="text-xs text-muted-foreground truncate">{props.viewer.userId}</Text>
        </View>
      </View>
      <View class="gap-1.5">
        <View class="flex-row justify-between">
          <Text class="text-xs text-muted-foreground">{t.status}</Text>
          <Text class="text-xs font-medium text-ok">{t.online}</Text>
        </View>
        {role() || props.store.canGrantViewerRole(props.viewer) ? <View class="flex-row items-center justify-between">
          <Text class="text-xs text-muted-foreground">{t.access}</Text>
          {props.store.canGrantViewerRole(props.viewer) ? <Menu placement="bottom" align="end"
            popupClass={"w-40 "+MENU_POPUP_CLASS} trigger={<Button testID="viewer-access"
              accessibilityLabel={labels.roleSelectAria.replace("{{name}}",name)}
              class="flex-row items-center gap-1 px-2 py-1 bg-accent rounded-md">
              <Text class="text-xs text-foreground">{t.role[role() ?? "collaborator"]}</Text>
              <Icon name="chevronDown" size={12}/>
            </Button>}>
            {roles.map(r=><MenuItem testID={"grant-"+r} class={MENU_ITEM_CLASS}
              onSelect={()=>props.store.grantViewerRole(props.viewer,r)}>
              <MenuCheck selected={r===(role() ?? "collaborator")}/>
              <Text class="text-xs text-foreground">{t.role[r]}</Text>
            </MenuItem>)}
          </Menu> : <Text class="text-xs text-foreground">{t.role[role()!]}</Text>}
        </View> : null}
        {props.viewer.verified===true ? <View class="flex-row justify-between">
          <Text class="text-xs text-muted-foreground">{labels.verifiedAria}</Text>
          <Text class="text-xs font-medium text-ok">{labels.verifiedTitle}</Text>
        </View> : null}
        {owed()>0 ? <View class="flex-row justify-between">
          <Text class="text-xs text-muted-foreground">{t.owed}</Text>
          <Text class="text-xs font-medium text-foreground">{(owed()===1?t.owedCount_one:t.owedCount_other).replace("{{count}}",String(owed()))}</Text>
        </View> : null}
      </View>
      {props.viewer.userId===props.store.viewerId() ? <Text class="text-[11px] italic text-muted-foreground">{t.isYou}</Text> : null}
    </View>
  </Popover>;
}
