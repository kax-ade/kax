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

function viewerAvatar(store:KaxStore,viewer:()=>PresenceViewer|undefined,origin?:"relay") {
  const picture=signal("");
  effect(()=>{
    const person=viewer();
    if(!person){picture.set("");return;}
    const version=person.avatar;
    const replacement=store.viewerOverride(person.userId,version,origin);
    picture.set(replacement??"");
    if (replacement!==undefined) return;
    if (!version) return;
    let live=true;
    cleanup(()=>{live=false;});
    void store.viewerPicture(person.userId,version,origin).then(data=>{if (live) picture.set(data);});
  });
  return picture;
}

function ViewerCard(props:{store:KaxStore;viewer:PresenceViewer;row?:boolean}) {
  const name = ()=>props.viewer.name || props.viewer.userId;
  const picture=viewerAvatar(props.store,()=>props.viewer);
  const unverified = ()=>props.store.activeSession()?.origin==="relay" && props.viewer.verified!==true;
  const label = ()=>(unverified() ? t.openCardUnverifiedAria : t.openCardAria).replace("{{name}}",name);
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
    <ProfileDetails store={props.store} viewer={props.viewer} picture={picture()} label={label()} online grant/>
  </Popover>;
}

// Only the attached viewer strip can change roles. A foreign mention may
// use the same ID as a viewer on this relay; never resolve that ID here.
export function MessageProfile(props:{store:KaxStore;userId:string;fallback:string;label:string;foreign?:boolean}) {
  const known=()=>props.foreign?undefined:props.store.people().directory.get(props.userId);
  const online=()=>!!known() && props.store.people().online.has(props.userId);
  const picture=viewerAvatar(props.store,()=>online()?known():undefined);
  return <ProfileDetails store={props.store} viewer={known()??{userId:props.userId,name:props.fallback}}
    fallback={props.fallback} foreign={props.foreign}
    picture={picture()} label={props.label} online={online()} unknown={!known()}/>;
}

export function DirectoryProfile(props:{store:KaxStore;userId:string;name:string;suffix?:string}) {
  const name=()=>props.name.trim() || props.userId;
  const label=()=>t.openCardAria.replace("{{name}}",name);
  return <Popover placement="bottom" align="start" margin={8} offset={5}
    popupClass="w-64 rounded-lg border border-border bg-popover p-3 gap-3 shadow-md"
    trigger={<Button testID={"directory-profile-"+props.userId} accessibilityLabel={label()}
      class="self-start max-w-full rounded hover:bg-row-hover">
      <Text class="text-sm text-foreground truncate">{name()+(props.suffix??"")}</Text>
    </Button>}>
    <DirectoryDetails store={props.store} userId={props.userId} name={name()} label={label()}/>
  </Popover>;
}

function DirectoryDetails(props:{store:KaxStore;userId:string;name:string;label:string}) {
  const live=()=>props.store.relayPeople().online.has(props.userId)?
    props.store.relayPeople().directory.get(props.userId):undefined;
  const picture=viewerAvatar(props.store,live,"relay");
  return <ProfileDetails store={props.store} origin="relay" label={props.label}
    viewer={live()??{userId:props.userId,name:props.name}} fallback={props.name}
    picture={picture()} online={!!live()}/>;
}

function ProfileDetails(props:{store:KaxStore;viewer:PresenceViewer;picture:string;label:string;origin?:"relay";
  online:boolean;unknown?:boolean;grant?:boolean;foreign?:boolean;fallback?:string}) {
  const name=()=>props.viewer.name.trim() || props.fallback || props.viewer.userId;
  const role=()=>props.online?roles.find(r=>r===props.viewer.role):undefined;
  const canGrant=()=>props.grant && props.store.canGrantViewerRole(props.viewer);
  const owed=()=>props.unknown?0:props.store.viewerOwed(props.viewer.userId,props.origin);
  return <View testID="viewer-profile" class="gap-3" accessibilityLabel={props.label}>
      <View class="flex-row items-center gap-2.5">
        <Face id={props.viewer.userId} name={name()} picture={props.picture} size={36}/>
        <View selectable class="flex-1">
          <Text class="text-sm text-foreground font-medium truncate">{name()}</Text>
          <Text class="text-xs text-muted-foreground truncate">{props.viewer.userId}</Text>
        </View>
      </View>
      {props.unknown?<Text class="text-xs text-foreground bg-muted rounded-md p-2">{t.unknown}</Text>:<View class="gap-1.5">
        <View class="flex-row justify-between">
          <Text class="text-xs text-muted-foreground">{t.status}</Text>
          <Text class={"text-xs font-medium "+(props.online?"text-ok":"text-muted-foreground")}>{props.online?t.online:t.offline}</Text>
        </View>
        {role() || canGrant() ? <View class="flex-row items-center justify-between">
          <Text class="text-xs text-muted-foreground">{t.access}</Text>
          {canGrant() ? <Menu placement="bottom" align="end"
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
        {props.online && props.viewer.verified===true ? <View class="flex-row justify-between">
          <Text class="text-xs text-muted-foreground">{labels.verifiedAria}</Text>
          <Text class="text-xs font-medium text-ok">{labels.verifiedTitle}</Text>
        </View> : null}
        {owed()>0 ? <View class="flex-row justify-between">
          <Text class="text-xs text-muted-foreground">{t.owed}</Text>
          <Text class="text-xs font-medium text-foreground">{(owed()===1?t.owedCount_one:t.owedCount_other).replace("{{count}}",String(owed()))}</Text>
        </View> : null}
      </View>}
      {!props.foreign && props.viewer.userId===props.store.viewerId(props.origin) ? <Text class="text-[11px] italic text-muted-foreground">{t.isYou}</Text> : null}
    </View>;
}
