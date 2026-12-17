import { cleanup, computed, effect, inputModality, keymap, signal, Text, View, windowSize, type InputRef, type ViewRef } from "nsh";
import { Button, HoverCard, Menu, MenuItem, MenuSeparator, Tooltip } from "nsh/base";
import { Input } from "../ui/Input";
import type { KaxStore } from "../store";
import { activityTime, chatView, localBinding, pinKey, sessionList, type ProjectGroup } from "../sessionView";
import { redactEndpoint } from "../../../packages/protocol/src/redactEndpoint";
import { formatInstant, spawnSourceLine } from "../../../packages/client/src/components/sessionProvenanceText";
import { badgeLabel } from "../../../packages/client/src/components/transcript/mentions";
import { activityLabel, cardRelativeTime, messageTimestamp, sidebarCatalog } from "../locale";
import { truncateForTooltip } from "../../../packages/client/src/lib/tooltip";

import type { SessionSummary } from "../types";
import { Icon } from "../ui/icons";
import { ProviderIcon, providerLabel } from "../ui/ProviderIcon";
import {
  ICON_BTN_24,
  MENU_ITEM_CLASS,
  MENU_POPUP_CLASS,
  MENU_SEP_CLASS,
  TOOLTIP_CLASS,
} from "../ui/tokens";
import { basenameOf } from "../workspace";
import { AddThisMachine } from "./AddThisMachine";
import { PinnedPluginBand } from "./PluginFiles";

function sourceText(catalog:ReturnType<typeof sidebarCatalog>['session'],key:string, params?:Record<string,unknown>) {
  const [,section,field] = key.split(".");
  const labels = section === "branch" ? catalog.branch : catalog.chatList;
  const text = (labels as Record<string,unknown>)[field];
  return typeof text === "string" ? text.replace(/{{(\w+)}}/g,(_,name)=>String(params?.[name] ?? "")) : "";
}

function Provenance(props:{copy:ReturnType<typeof sidebarCatalog>;chat:SessionSummary; last:number}) {
  const translate=(key:string,params?:Record<string,unknown>)=>sourceText(props.copy.session,key,params);
  const source=computed(()=>spawnSourceLine(translate,props.chat));
  const time = (at:number) => {
    if (!Number.isFinite(at) || at <= 0) return undefined;
    const date = new Date(at);
    const now=Date.now();
    const language=props.copy.language;
    try {
      if (typeof Intl!=="undefined" && Intl.RelativeTimeFormat?.supportedLocalesOf?.(language).length &&
          Intl.DateTimeFormat?.supportedLocalesOf?.(language).length)
        return formatInstant(date.toISOString(),language,now);
    } catch { /* Older engines can report locale support but reject formatting options. */ }
    return {relative:cardRelativeTime(at-now,language),
      absolute:messageTimestamp(date,language,true)};
  };
  const start = ()=>Date.parse(props.chat.startedAt ?? "");
  const started=computed(()=>time(start()));
  const last=computed(()=>!props.chat.modifiedAt && props.last===start()?undefined:time(props.last));
  return <>{source() || started() || last() ? <View class="gap-1.5">
    {source() ? <View class="flex-row items-center gap-2">
      <Icon name={props.chat.automated ? "bot" : "squareTerminal"} size={14}/>
      <Text class="text-xs text-muted-foreground flex-1">{source()}</Text>
    </View> : null}
    {started() ? <View class="flex-row items-center gap-2">
      <Icon name="clock" size={14}/>
      <Text class="text-xs text-muted-foreground flex-1">{translate("session.chatList.cardStarted",started())}</Text>
    </View> : null}
    {last() ? <View class="flex-row items-center gap-2">
      <Icon name="history" size={14}/>
      <Text class="text-xs text-muted-foreground flex-1">{translate("session.chatList.cardLastActive",last())}</Text>
    </View> : null}
  </View> : null}</>;
}

// Like Tauri's hoverCard.ts, defer a competing title only inside the
// triangle from the pointer's last position on the row to the popup edge.
type Point={x:number;y:number};
type MousePosition={pagePosition:Point};
type CardId=symbol|string;
const activeCard = signal<CardId|null>(null);
let aim:{open:()=>boolean;from:Point;left:number;right:number;top:number;bottom:number}|undefined;
let waiting:{open:()=>void;timer:ReturnType<typeof setTimeout>}|undefined;
function cancelWait() {
  clearTimeout(waiting?.timer);
  waiting=undefined;
}
function crossing(point:Point) {
  if(!aim?.open())return false;
  const {from,left,right,top,bottom}=aim;
  // A corner exposes two edges; either is a valid route to the popup.
  function toward(origin:number,position:number,min:number,max:number,
    crossOrigin:number,crossPosition:number,start:number,end:number){
    const edge=origin<min?min:origin>max?max:undefined;
    if(edge===undefined)return false;
    const progress=(position-origin)/(edge-origin);
    return progress>0 && progress<=1 && crossPosition>=crossOrigin+(start-crossOrigin)*progress &&
      crossPosition<=crossOrigin+(end-crossOrigin)*progress;
  }
  return toward(from.x,point.x,left,right,from.y,point.y,top,bottom) ||
    toward(from.y,point.y,top,bottom,from.x,point.x,left,right);
}
function previewCard(blocked:()=>boolean,id:CardId=Symbol()) {
  let focused=false;
  let last:Point|undefined;
  let popup:ViewRef|undefined;
  let bounds:Awaited<ReturnType<ViewRef["measure"]>>;
  let pause:ReturnType<typeof setTimeout>|undefined;
  const open=()=>activeCard()===id && !blocked();
  function close(){
    focused=false;
    if(waiting?.open===show)cancelWait();
    if(activeCard()!==id)return;
    aim=undefined;
    activeCard.set(null);
  }
  function show(){
    if(waiting?.open===show)cancelWait();
    if(blocked() || pause!==undefined)return;
    cancelWait();
    aim=undefined;
    activeCard.set(id);
  }
  function enter({pagePosition}:MousePosition) {
    last=pagePosition;
    if(!open() && crossing(last)){
      if(waiting?.open===show)return;
      cancelWait();
      waiting={open:show,timer:setTimeout(show,300)};
      return;
    }
    show();
  }
  function move({pagePosition}:MousePosition){
    last=pagePosition;
    if(waiting?.open===show && !crossing(last))show();
  }
  function offTitle(){
    if(waiting?.open===show)cancelWait();
    clearTimeout(pause);
    pause=undefined;
  }
  function leave(event:MousePosition){
    offTitle();
    if(open() && last && bounds){
      const {pagePosition:{x,y},bounds:{size}}=bounds;
      // Follow the edge facing the title, including when the popup is below it.
      const right=x+size.width;
      const bottom=y+size.height;
      aim={open,from:last,left:x,right,top:y,bottom};
      const point=event.pagePosition;
      const inside=point.x>=x && point.x<=right && point.y>=y && point.y<=bottom;
      // Project headings keep their full grace period. If the host supplies
      // no movement on leave, let HoverCard handle the gap as usual.
      if(typeof id==="symbol" && !focused && !inside && !crossing(point) &&
          (point.x!==last.x || point.y!==last.y))close();
    }
    last=undefined;
  }
  function press(){
    close();
    clearTimeout(pause);
    pause=setTimeout(()=>{
      pause=undefined;
      if(last && activeCard()===null)show();
    },1000);
  }
  function measure(){
    const node=popup;
    if(node)void node.measure().then(rect=>{if(popup===node)bounds=rect;});
  }
  function reached(){
    if(open()){aim=undefined;cancelWait();}
  }
  cleanup(()=>{
    clearTimeout(pause);
    if(waiting?.open===show)cancelWait();
    if(aim?.open===open)aim=undefined;
    if(typeof id==="symbol" && activeCard()===id)activeCard.set(null);
  });
  function change(event:{open:boolean;reason:string}) {
    if(event.open){
      if(event.reason!=="hover")show();
    }else if(!focused || event.reason!=="hover"){
      const next=open() && event.reason==="hover"?waiting?.open:undefined;
      close();
      next?.();
    }
  }
  return {open,close,change,enter,move,leave,offTitle,press,measure,reached,
    ref:(node:ViewRef|undefined)=>{popup=node;bounds=null;},
    focus:()=>{focused=true;show();},blur:()=>{focused=false;close();}};
}

// The trigger blurs before its popup receives focus. Keep both mounted
// through that handoff in either direction, closing only on a true exit.
function previewNavigation(card:ReturnType<typeof previewCard>,target:()=>ViewRef|undefined,opener:()=>ViewRef|undefined) {
  let inside=false;
  let restoring:ReturnType<typeof setTimeout>|undefined;
  const trigger=signal(false);
  let leaving:ReturnType<typeof setTimeout>|undefined;
  function resetRestore() { clearTimeout(restoring); restoring=undefined; }
  cleanup(()=>{clearTimeout(leaving);resetRestore();});
  function focus() {
    clearTimeout(leaving);
    if (restoring===undefined) card.focus();
  }
  function blur() {
    clearTimeout(leaving);
    leaving=setTimeout(card.blur,0);
  }
  effect(()=>{
    if (!card.open()) {inside=false;return;}
    if (!trigger()) return;
    return keymap.bind("right",()=>target()?.focus(),{when:"notEditing",forFocus:true});
  });
  function change(event:Parameters<typeof card.change>[0]) {
    const restore=!event.open && event.reason==="cancel" && inside;
    card.change(event);
    const node=restore?opener():undefined;
    if (node) {
      // Focus events arrive asynchronously. Bound the suppression if the
      // original row disappears before the host can focus it.
      resetRestore();
      restoring=setTimeout(resetRestore,200);
      node.focus();
    }
  }
  return {
    change,focus,blur,unregister:()=>{resetRestore();trigger.set(false);},
    enter:()=>{trigger.set(true);focus();},leave:()=>{resetRestore();trigger.set(false);blur();},
    enterPopup:()=>{inside=true;focus();},leavePopup:()=>{inside=false;blur();},
  };
}

/**
 * Session status and unanswered mentions are independent, as in Tauri.
 * Pin and Archive occupy the time slot on hover and remain accessible in the menu.
 */
export function SessionRow(props: {
  store: KaxStore;
  session: SessionSummary;
  archived?: boolean;
  showFolder?: boolean;
  onReady?: (node:ViewRef)=>void;
}) {
  const { store, session, archived = false, showFolder = false } = props;
  const copy=computed(()=>sidebarCatalog(store.settings().locale));
  const labels=()=>copy().session.chatList;
  const endpoint=session.endpoint && redactEndpoint(session.endpoint);
  const selected = () =>
    !store.draftMode() &&
    store.activeWorkspacePage() === null &&
    store.selectedSessionId() === session.sessionId;
  const mentions = () => store.sessionMentions(session);
  const badge = () => badgeLabel(mentions());
  const plural = () => mentions()===1 ? "one" : "other";
  const status = session.state==="occupied" && session.status==="ended" ? "running" : session.status || session.state || "";
  const dot = status==="running" ? "bg-ok" : status==="error" ? "bg-destructive" : "bg-muted-foreground";
  const last = computed(() => activityTime(store,session));
  const relTime = () => activityLabel(last(),copy().session.sessionList);
  const rowLabel = () => sourceText(copy().session,"session.chatList."+(badge() ? "openSessionMentionsAria_"+plural()
    : session.done ? "openDoneSessionAria" : "openSessionAria"),
    {title:store.sessionTitle(session),count:mentions(),status,when:relTime()});
  const menuOpen = signal(false);
  const draft = signal<string|null>(null);
  let editor:InputRef|undefined;
  let opener:ViewRef|undefined;
  let titleBounds:import("nsh").Bounds|undefined;
  function rename() {
    if (store.filing.reason(session,true)) return;
    draft.set(session.name ?? "");
  }
  function finish(save:boolean,keyboard:boolean) {
    const value=draft()?.trim();
    if (draft()===null) return;
    draft.set(null);
    if (save && value && value!==session.name) store.renameSession(session,value);
    if (keyboard) opener?.focus();
  }
  const editing=computed(()=>draft()!==null);
  effect(()=>{
    if (!editing()) return;
    const timer=setTimeout(()=>{ editor?.focus(); editor?.selectAll(); },0);
    const release=keymap.bind("escape",()=>finish(false,true),{when:"always",overFocused:true});
    return ()=>{clearTimeout(timer);release();};
  });
  const card = previewCard(()=>menuOpen() || editing());
  // Let the pointer cross a row action on its way to the preview. Staying
  // over an action should leave its own tooltip unobstructed.
  let grace:ReturnType<typeof setTimeout>|undefined;
  function actionLeave() {
    clearTimeout(grace);
    grace=undefined;
  }
  cleanup(actionLeave);
  function actionEnter() {
    if (card.open() && grace===undefined) grace=setTimeout(()=>{
      grace=undefined;
      card.change({open:false,reason:"hover"});
    },200);
  }
  function titleEnter(event:MousePosition) {
    actionLeave();
    card.enter(event);
  }
  const actionHover={onMouseEnter:actionEnter,onMouseLeave:actionLeave};
  let details:ViewRef|undefined;
  const navigation=previewNavigation(card,()=>details,()=>opener);
  const key = pinKey(session);
  const pinned = () => store.settings().pinnedSessions.includes(key);
  const togglePin = () => {
    const keys = store.settings().pinnedSessions;
    store.updateSettings({ pinnedSessions: pinned() ? keys.filter(k => k !== key) : [...keys, key] });
  };
  const blocked = () => store.filing.reason(session);
  const archive = () => {
    if(blocked())return;
    if(archived)store.unarchiveSession(session);
    else store.archiveSession(session);
  };
  const renameBlock=()=>store.filing.reason(session,true);
  const archiveLabel=()=>archived?labels().unarchive:labels().archive;
  const archiveAria=()=>(archived?labels().unarchiveSessionAria:labels().archiveSessionAria).replace("{{title}}",()=>store.sessionTitle(session));
  const renameAria=()=>labels().renameSessionAria.replace("{{title}}",()=>store.sessionTitle(session));
  const pinAria=()=> (pinned()?labels().unpinSessionAria:labels().pinSessionAria).replace("{{title}}",()=>store.sessionTitle(session));
  const actionClass = "absolute pointer-events-none group-hover:pointer-events-auto group-focus-within:pointer-events-auto w-6 h-6 rounded-md items-center justify-center hover:bg-accent opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100";
  const machine = () => {
    const id=session.machineId;
    if (session.origin==="local" || (!session.origin && (id==="local" || id===store.daemonInfo()?.machineId))) {
      return store.settings().localDisplayName || store.machineDisplayName(id,"local");
    }
    return store.remoteMachines().find(m=>m.machineId===id)?.name || id;
  };
  const cardBelow = () => windowSize().width < store.settings().sidebarWidth + 332;

  return (
    <HoverCard openDelay={0} closeDelay={200} open={card.open()} onOpenChange={navigation.change}
      placement={cardBelow()?"bottom":"right"} align="start" offset={8}
      popupClass="w-64 rounded-md border border-border bg-popover shadow-md"
      trigger={<View onFocusIn={navigation.focus} onFocusOut={navigation.blur}
      onMouseMove={card.move} onMouseLeave={card.leave}
      class={
        selected()
          ? "group relative rounded-md bg-row-selected flex-row items-center pr-1"
          : "group relative rounded-md hover:bg-row-hover flex-row items-center pr-1"
      }
    >
      {editing() ? <View class="flex-1 flex-row gap-2 items-center px-2">
        <View class="w-3.5 h-3.5 items-center justify-center">
          <View testID={"session-status-"+session.sessionId} class={"w-1.5 h-1.5 rounded-full "+dot}/>
        </View>
        {pinned()?<Icon name="pin" size={12} tone="muted"/>:null}
        <Input testID={"rename-input-"+session.sessionId} ref={node=>{editor=node;}}
        class="flex-1 h-7 rounded-md px-2 text-xs bg-accent text-foreground border border-primary"
        value={draft() ?? ""} accessibilityLabel={renameAria()}
        onChange={e=>draft.set(e.value)} onSubmit={()=>finish(true,true)} onBlur={()=>finish(true,false)}/>
      </View>
        : <>
      <View role="button" focusable ref={node=>{opener=node; if(node) props.onReady?.(node);}}
        testID={`session-row-${session.sessionId}`}
        onMouseEnter={titleEnter} onMouseLeave={card.offTitle}
        onPressDown={e=>{if(e.clickCount)card.press();}}
        onFocus={navigation.enter} onBlur={navigation.unregister}
        accessibilityLabel={rowLabel()}
        class="flex-1 flex-row items-center gap-2 py-1.5 pl-2 pr-1"
        onPress={e=>{
          card.close();
          const {x,y}=e.position;
          const title=titleBounds;
          if (e.clickCount===2 && title && x>=title.origin.x && x<title.origin.x+title.size.width &&
            y>=title.origin.y && y<title.origin.y+title.size.height) rename();
          else store.selectSession(session.sessionId);
        }}
      >
        <View class="relative w-3.5 h-3.5 items-center justify-center"
          onMouseEnter={()=>card.change({open:false,reason:"hover"})} onMouseLeave={titleEnter}
          tooltip={<Tooltip disabled={menuOpen()} class={TOOLTIP_CLASS}><Text testID={"provider-hint-"+session.sessionId} class="text-xs text-popover-foreground">{providerLabel(session.vendor)}</Text></Tooltip>}>
          <View testID={`session-status-${session.sessionId}`} class={`w-1.5 h-1.5 rounded-full group-hover:opacity-0 ${dot}`} />
          <View testID={`session-provider-${session.sessionId}`} class="absolute inset-0 opacity-0 group-hover:opacity-100">
            <ProviderIcon vendor={session.vendor} working={store.sessionWorking(session)} />
          </View>
        </View>
        {pinned()?<Icon name="pin" size={12} tone="muted"/>:null}
        <Text onLayout={e=>{titleBounds=e.bounds;}} class="text-foreground text-xs font-normal flex-1 truncate">
          {showFolder && session.cwd
            ? `${store.sessionTitle(session)} · ${basenameOf(session.cwd)}`
            : store.sessionTitle(session)}
        </Text>
        {badge() ? (
          <View testID={"session-mentions-"+session.sessionId} class="shrink-0 px-1.5 rounded-full bg-primary"
            tooltip={<Tooltip disabled={menuOpen()} class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">
              {sourceText(copy().session,"session.chatList.mentionBadgeTitle_"+plural(),{count:mentions()})}
            </Text></Tooltip>}>
            <Text class="text-primary-foreground text-[10px] leading-4 font-medium">{badge()}</Text>
          </View>
        ) : null}
        <Text testID={`session-time-${session.sessionId}`} class={`text-muted-foreground text-[11px] min-w-12 text-right group-hover:opacity-0 group-focus-within:opacity-0 ${menuOpen() ? "opacity-0" : ""}`}>{relTime()}</Text>
      </View>

      <Button {...actionHover} testID={`session-pin-${session.sessionId}`} class={`${actionClass} right-14`}
        accessibilityLabel={pinAria()}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{truncateForTooltip(pinAria())}</Text></Tooltip>}
        onPress={togglePin}>
        <Icon name={pinned() ? "pinOff" : "pin"} size={12} />
      </Button>
      <Button {...actionHover} testID={`session-archive-${session.sessionId}`} class={`${actionClass} right-[30px]`}
        accessibilityLabel={archiveAria()}
        accessibilityState={{disabled:!!blocked()}} accessibilityDescription={blocked()??undefined}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{blocked() || archiveLabel()}</Text></Tooltip>}
        onPress={archive}>
        <View class={blocked()?"opacity-50":""}><Icon name={archived ? "refresh" : "archive"} size={12} /></View>
      </Button>
      <Menu
        onOpenChange={event=>{card.close();menuOpen.set(event.open);}}
        placement="bottom"
        align="end"
        offset={4}
        popupClass={`w-44 ${MENU_POPUP_CLASS}`}
        trigger={
          <Button
            testID={`session-menu-${session.sessionId}`}
            {...actionHover}
            accessibilityLabel={labels().sessionMenuAria.replace("{{title}}",()=>store.sessionTitle(session))}
            tooltip={<Tooltip disabled={menuOpen()} class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{labels().sessionMenuTitle}</Text></Tooltip>}
            class={`w-6 h-6 rounded-md items-center justify-center group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 hover:bg-accent ${menuOpen() ? "bg-accent" : "opacity-0"}`}
          >
            <Icon name="moreHorizontal" size={13} tone="muted" />
          </Button>
        }
      >
        <MenuItem testID={"rename-session-"+session.sessionId} accessibilityLabel={renameAria()} class={MENU_ITEM_CLASS+(renameBlock()?" opacity-50":"")}
          accessibilityState={{disabled:!!renameBlock()}} accessibilityDescription={renameBlock()}
          closeOnSelect={!renameBlock()} onSelect={rename}
          tooltip={renameBlock()?<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{renameBlock()}</Text></Tooltip>:undefined}>
          <Icon name="pencil" size={14} tone="foreground"/>
          <Text class="text-sm text-popover-foreground">{labels().renameTitle}</Text>
        </MenuItem>
        {renameBlock() && inputModality()==="keyboard"?<Text testID={"rename-reason-"+session.sessionId}
          class="text-[11px] text-muted-foreground px-2 pb-1">{renameBlock()}</Text>:null}
        <MenuItem testID={`session-menu-pin-${session.sessionId}`} accessibilityLabel={pinAria()} class={MENU_ITEM_CLASS} onSelect={togglePin}>
          <Icon name={pinned() ? "pinOff" : "pin"} size={14} tone="foreground" />
          <Text class="text-sm text-popover-foreground">{pinned()?labels().unpin:labels().pin}</Text>
        </MenuItem>
        <MenuItem accessibilityLabel={archiveAria()}
          testID={
            archived
              ? `unarchive-session-${session.sessionId}`
              : `archive-session-${session.sessionId}`
          }
          class={MENU_ITEM_CLASS+(blocked()?" opacity-50":"")}
          accessibilityState={{disabled:!!blocked()}} accessibilityDescription={blocked()}
          closeOnSelect={!blocked()} onSelect={archive}
          tooltip={blocked()?<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{blocked()}</Text></Tooltip>:undefined}
        >
          <Icon name={archived ? "refresh" : "archive"} size={14} tone="foreground" />
          <Text class="text-popover-foreground text-sm">
            {archiveLabel()}
          </Text>
        </MenuItem>
        {blocked() && inputModality()==="keyboard"?<Text testID={"archive-reason-"+session.sessionId}
          class="text-[11px] text-muted-foreground px-2 pb-1">{blocked()}</Text>:null}
      </Menu>
      </>}
    </View>}>
      <View testID={"session-card-"+session.sessionId} selectable class="p-3 gap-1.5"
        focusable ref={node=>{details=node;card.ref(node);}} onFocusIn={navigation.enterPopup} onFocusOut={navigation.leavePopup}
        onLayout={card.measure} onMouseEnter={card.reached}
        onMouseLeave={()=>card.change({open:false,reason:"hover"})}
        accessibilityLabel={labels().sessionCardAria.replace("{{title}}",()=>store.sessionTitle(session))}>
        <View class="flex-row items-start gap-2">
          <Text class="text-sm font-medium flex-1 text-popover-foreground" style={{numberOfLines:3}}>{store.sessionTitle(session)}</Text>
          <Text class="text-muted-foreground text-[11px]">{relTime()}</Text>
        </View>
        <View class="flex-row items-start gap-2" accessibilityLabel={labels().sessionCardProvider}>
          <ProviderIcon vendor={session.vendor} working={store.sessionWorking(session)} />
          <Text class="text-xs text-muted-foreground">{providerLabel(session.vendor)}</Text>
          {session.model?<><Text class="text-xs text-muted-foreground">·</Text>
            <Text class="text-xs font-mono text-muted-foreground flex-1">{session.model}</Text></>:null}
        </View>
        {endpoint?<View class="flex-row items-start gap-2">
          <Icon name="globe" size={14}/>
          <Text class="text-xs text-muted-foreground font-mono flex-1">{endpoint}</Text>
        </View>:null}
        <View class="flex-row items-center gap-2">
          <Icon name="monitor" size={14} />
          <Text class="text-xs text-muted-foreground shrink truncate">{machine()}</Text>
        </View>
        <View class="flex-row items-center gap-2">
          <Icon name="folder" size={14} />
          <Text class="text-xs font-mono text-muted-foreground flex-1">{session.cwd}</Text>
        </View>
        {card.open() ? <Provenance copy={copy()} chat={session} last={last()}/> : null}
      </View>
    </HoverCard>
  );
}

function sameItems<T>(a:T[],b:T[]){
  return a.length===b.length && a.every((v,i)=>v===b[i]);
}
function sameGroups(a:ProjectGroup[],b:ProjectGroup[]){
  return a.length===b.length && a.every((g,i)=>{
    const h=b[i];
    return g.key===h.key && g.entry.root===h.entry.root && sameItems(g.entry.folders,h.entry.folders)
      && sameItems(g.folders,h.folders) && sameItems(g.sessions,h.sessions) && g.sessionCount===h.sessionCount
      && g.pages===h.pages && g.remaining===h.remaining && g.nextChat===h.nextChat;
  });
}
/**
 * Project/folder-grouped session tree matching `ChatList.tsx` + `SessionGroup.tsx`:
 * - Groups by canonical `projectId` or normalized `cwd` (never merges colliding basenames)
 * - Collapsible group header with folder icon, bold title, count, and `+` New chat in folder action
 */
export function ChatList(props: { store: KaxStore }) {
  const { store } = props;
  const copy=computed(()=>sidebarCatalog(store.settings().locale));
  const labels=()=>copy().session.chatList;

  const archiveHovered = signal(false);
  const archiveCount = computed(()=>store.archivedSessions().length);
  const archiveLabel = () => (archiveCount()===1 ? labels().archivedCount_one : labels().archivedCount_other)
    .replace("{{count}}",String(archiveCount()));
  const batches = signal<Record<string, number>>({});
  let reveal:{key:string;chat:string}|undefined;
  const list = computed(() => sessionList(store, batches()));
  // Selection recomputes the date/page limits. Keep the actual title nodes
  // (and their pointer, focus and click pause) when the rows didn't change.
  const pinned = computed(() => list().pinned,{equals:sameItems});
  const groups = computed(() => list().groups,{equals:sameGroups});
  // Reconnecting a checkout or pinning a project rebuilds the groups. Keep
  // the same preview while its heading is still in this sidebar.
  const projectMenu=signal<string|null>(null);
  const sidebarMachineId=computed(()=>store.sidebarMachine()?.machineId);
  const projectCardId=(key:string)=>JSON.stringify([store.relayUrl(),store.relayAccountId(),store.shared.selected(),
    sidebarMachineId(),key]);
  effect(()=>{
    const id=activeCard();
    if (typeof id==="string" && !groups().some(g=>projectCardId(g.key)===id)) activeCard.set(null);
  });
  const projectBelow = () => windowSize().width < store.settings().sidebarWidth + 364;
  function showAll() {
    const views={...store.settings().machineSessionViews};
    for (const id of list().hiddenByWindow) views[id]={...chatView(store,id),window:"all"};
    store.updateSettings({machineSessionViews:views});
  }
  const projectPinned = (group: ProjectGroup) => store.settings().pinnedProjects.includes(group.entry.key);
  function togglePin(group: ProjectGroup) {
    const ids = store.settings().pinnedProjects;
    const key = group.entry.key;
    store.updateSettings({pinnedProjects: projectPinned(group) ? ids.filter(id => id !== key) : [...ids, key]});
  }

  return (
    <View class="gap-1">
      {store.projectActionError()?<Button class="p-2" onPress={()=>store.projectActionError.set("")}>
        <Text class="text-xs text-destructive">{store.projectActionError()}</Text>
      </Button>:null}
      <AddThisMachine store={store}/>
      <PinnedPluginBand store={store}/>
      {pinned().length ? (
        <View class="mb-1">
          <View class="flex-row items-center gap-1.5 px-2 py-1">
            <Icon name="pin" size={12} />
            <Text class="text-muted-foreground text-[11px] font-medium">{labels().pinnedSessionsHeading.toUpperCase()}</Text>
          </View>
          {pinned().map(session => <SessionRow store={store} session={session} />)}
        </View>
      ) : null}
      {groups().length === 0 && !pinned().length ? (
        <View class="px-2 py-4 gap-1">
          <Text class="text-muted-foreground text-xs">
            {store.connectionState() === "connected" || store.relayState() === "connected"
              ? labels().noProjects
              : store.connectionState()==="connecting" ? labels().connecting : labels().disconnected}
          </Text>
        </View>
      ) : (
        groups().map((group) => {
          const isCollapsed = computed(() => store.settings().collapsedProjects[group.key] === true);
          const remaining = () => group.remaining;
          const total = group.sessionCount;
          const foldedCount = group.sessions.length + group.remaining;
          const more=(aria=false)=>sourceText(copy().session,"session.chatList."+(aria?"loadMoreAria":"loadMore")+
            (remaining()===1?"_one":"_other"),{count:remaining(),name:group.label});
          const {entry} = group;
          // The card describes the sidebar host; the shortcut prefers the
          // computer the reader is using, even while browsing another host.
          const bound = entry.root.sharedId ? localBinding(store) : undefined;
          const target = bound && bound !== sidebarMachineId()
            ? entry.folders.find(f=>f.machineId===bound) : group.folders[0];
          const noLocalFolder = !target;
          const shortcutLabel = () => noLocalFolder ? labels().openProjectFolders : labels().newChatIn;
          const card=previewCard(()=>projectMenu()===group.key,projectCardId(group.key));
          let pinButton:ViewRef|undefined;
          let heading:ViewRef|undefined;
          const navigation=previewNavigation(card,()=>pinButton,()=>heading);
          const pinLabel=()=>projectPinned(group)?labels().unpinProject:labels().pinProject;
          const edit = () => {card.close();store.projectDialog.set({entry,section:"General"});};
          const local = !entry.root.sharedId && entry.root.origin!=="relay" && !!entry.root.machineId && entry.root.machineId === store.daemonInfo()?.machineId;
          const assets=()=>local?store.assetTargets(entry.key).filter(tab=>group.folders.some(folder=>
            folder.machineId===tab.machineId && (folder.path || folder.repoRoot)===tab.root)):[];
          const actions=()=>copy().project.projectActions;
          const broken=entry.folders.filter(p=>p.projectId && p.health && p.health!=="ok" && p.origin);
          const machines=[...new Set(entry.folders.flatMap(p=>p.origin==="relay" && p.machineId &&
            store.remoteMachines().some(m=>m.machineId===p.machineId)?[p.machineId]:[]))];
          const recovery=broken.map(p=>{
            const name=store.machineDisplayName(p.machineId || "local",p.origin);
            const verb=p.health==="unauthenticated"?"signIn":"reconnect";
            const form=broken.length===1?"one":"other";
            const label=()=>actions()[`${verb}Label_${form}`].replace("{{machine}}",()=>name);
            const aria=()=>actions()[`${verb}Aria_${form}`].replace(/{{(machine|project)}}/g,(_,key)=>key==="machine"?name:entry.root.name);
            return {id:"project-recover-"+p.machineId+"-"+p.projectId,label,aria,retry:()=>store.reconnectProject(p)};
          });
          return (
            <View>
              <HoverCard openDelay={0} closeDelay={200} open={card.open()} onOpenChange={navigation.change}
                placement={projectBelow()?"bottom":"right"} align="start" offset={8}
                popupClass="w-72 rounded-md border border-border bg-popover shadow-md"
                trigger={<View class="group px-2 py-1 flex-row items-center gap-1"
                  onMouseEnter={card.enter} onMouseMove={card.move} onMouseLeave={card.leave}>
                <View class="flex-1 min-w-0" onFocusIn={navigation.enter} onFocusOut={navigation.leave}>
                <Button
                  testID={`project-header-${group.key}`} ref={node=>{heading=node;}}
                  accessibilityState={{expanded:!isCollapsed()}}
                  onPressDown={()=>{if(inputModality()!=="keyboard")card.press();}}
                  class="h-6 min-w-0 flex-row items-center gap-1.5 rounded-md hover:bg-row-hover"
                  onPress={() => {
                    card.close();
                    const collapsedProjects={...store.settings().collapsedProjects};
                    if(isCollapsed())delete collapsedProjects[group.key];
                    else collapsedProjects[group.key]=true;
                    store.updateSettings({collapsedProjects});
                  }}
                >
                  <Icon
                    name={noLocalFolder ? "folderMinus" : "folder"}
                    size={12}
                    tone="muted"
                  />
                  <Text class="text-muted-foreground text-xs font-bold truncate min-w-0 shrink">
                    {group.label}
                  </Text>
                  {noLocalFolder ? <Text class="rounded bg-muted px-1 text-[10px] text-muted-foreground shrink-0">
                    {labels().noLocalFolder}
                  </Text> : null}
                  {projectPinned(group) ? <Icon name="pin" size={10} /> : null}
                  {broken.length ? <Text class="shrink-0 rounded bg-destructive/10 px-1 text-[10px] text-destructive">
                    {broken[0].health==="unauthenticated"?labels().healthSignIn:labels().healthOffline}
                  </Text> : null}
                  {isCollapsed() && foldedCount > 0 ? (
                    <Text class="text-muted-foreground text-[11px]">
                      {String(foldedCount)}
                    </Text>
                  ) : null}
                  <Icon name={isCollapsed() ? "chevronRight" : "chevronDown"} size={12} />
                </Button>
                </View>
                <Menu placement="bottom" align="end" popupClass={MENU_POPUP_CLASS + " w-56"}
                  onOpenChange={event=>{
                    card.close();
                    if (event.open || projectMenu()===group.key) projectMenu.set(event.open?group.key:null);
                  }}
                  trigger={<Button testID={"project-menu-" + group.id} accessibilityLabel={labels().projectMenuAria.replace("{{name}}",()=>group.label)}
                    class={ICON_BTN_24 + " opacity-0 group-hover:opacity-100 focus:opacity-100"}><Icon name="moreHorizontal" size={13} /></Button>}>
                  <MenuItem class={MENU_ITEM_CLASS} onSelect={() => togglePin(group)}>
                    <Icon name={projectPinned(group) ? "pinOff" : "pin"} size={14} />
                    <Text class="text-sm text-popover-foreground">{projectPinned(group) ? labels().unpinProject : labels().pinProject}</Text>
                  </MenuItem>
                  {assets().map(tab=><MenuItem class={MENU_ITEM_CLASS} testID={"project-assets-"+tab.root}
                    accessibilityLabel={group.folders.length>1?tab.title+" · "+tab.root:tab.title}
                    onSelect={()=>store.openAssets(tab)}>
                    <View class="flex-1">
                      <Text class="text-sm text-popover-foreground">{tab.title}</Text>
                      {group.folders.length>1?<Text class="text-xs font-mono text-muted-foreground">{tab.root}</Text>:null}
                    </View>
                  </MenuItem>)}
                  {local ? <MenuItem class={MENU_ITEM_CLASS} onSelect={() => store.projectDialog.set({entry,section:"add"})}>
                    <Icon name="folderOpen" size={14} /><Text class="text-sm text-popover-foreground">{labels().addFolderToProject}</Text>
                  </MenuItem> : null}
                  <MenuItem class={MENU_ITEM_CLASS} onSelect={edit}>
                    <Icon name="settings" size={14} /><Text class="text-sm text-popover-foreground">{labels().editProject}</Text>
                  </MenuItem>
                  {machines.length || recovery.length ? <MenuSeparator class={MENU_SEP_CLASS}/> : null}
                  {recovery.map(r=><MenuItem class={MENU_ITEM_CLASS} onSelect={r.retry}>
                    <Text class="text-sm text-destructive flex-1">{r.label()}</Text>
                  </MenuItem>)}
                  {machines.map(id=><MenuItem class={MENU_ITEM_CLASS} testID={"project-permissions-"+id}
                    onSelect={()=>store.openMachineSettings(id,"permissions","relay")}>
                    <Text class="text-sm text-popover-foreground flex-1">{machines.length===1?actions().permissionsLabel_one:
                      actions().permissionsLabel_other.replace("{{machine}}",()=>store.machineDisplayName(id,"relay"))}</Text>
                  </MenuItem>)}
                </Menu>
                <Button testID={`group-new-chat-${group.key}`} accessibilityLabel={shortcutLabel().replace("{{name}}",()=>group.label)}
                  class={`${ICON_BTN_24} opacity-0 group-hover:opacity-100 focus:opacity-100`}
                  onPress={()=>{
                    card.close();
                    if (target) store.openNewChatDraft(target.path || target.repoRoot || "", target.machineId, entry, entry.root.sharedId ? "relay" : target.origin);
                    else store.projectDialog.set({entry,section:"Folders"});
                  }}>
                  <Icon name={noLocalFolder ? "settings" : "squarePen"} size={14} />
                </Button>
              </View>}>
                <View selectable class="gap-1.5 py-2 px-3" onFocusIn={navigation.enterPopup} onFocusOut={navigation.leavePopup}
                  ref={card.ref} onLayout={card.measure} onMouseEnter={card.reached}
                  accessibilityLabel={labels().projectCardLabel.replace("{{name}}",()=>group.label)}>
                  <View class="flex-row items-center gap-2">
                    <Icon name={noLocalFolder?"folderMinus":"folder"} size={14} />
                    <Text class="text-sm font-medium text-popover-foreground flex-1">{group.label}</Text>
                    <Button ref={node=>{pinButton=node;}} testID={"project-pin-"+group.key} class={ICON_BTN_24}
                      accessibilityLabel={pinLabel()} onPress={() => togglePin(group)}
                      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{pinLabel()}</Text></Tooltip>}>
                      <Icon name={projectPinned(group) ? "pinOff" : "pin"} size={13} />
                    </Button>
                  </View>
                  <Text class="text-xs text-muted-foreground">{(total===1?labels().sessionCount_one.replace("{{count}}","1"):
                    labels().sessionCount_other.replace("{{count}}",String(total)))+
                    (group.key===entry.key ? "" : " "+labels().inProject.replace("{{name}}",()=>entry.root.name))}</Text>
                  {group.folders.length ? <View class="border-t border-border pt-1.5">
                    {group.folders.map((folder,i) => (
                      <View class="flex-row items-center gap-2 py-0.5">
                        <Icon name="folder" size={14} />
                        <Text testID={"project-path-"+group.key+"-"+i} class="text-muted-foreground font-mono text-xs flex-1"
                          style={{numberOfLines:1,textOverflow:"ellipsis-start"}}
                          tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs font-mono text-popover-foreground max-w-96">{folder.path || folder.repoRoot}</Text></Tooltip>}>
                          {folder.path || folder.repoRoot}
                        </Text>
                      </View>
                    ))}
                  </View> : null}
                  {recovery.map(r=><Button testID={r.id} accessibilityLabel={r.aria()} onPress={r.retry} class="min-h-7 rounded bg-destructive/10 hover:bg-destructive/15 px-2 py-1">
                    <Text class="text-xs text-destructive">{r.label()}</Text>
                  </Button>)}
                  <Button testID={"project-card-edit-"+group.key} class="border-t border-divider pt-2 flex-row items-center gap-2" onPress={edit}>
                    <Icon name="settings" size={14} /><Text class="text-xs font-medium text-popover-foreground">{labels().editProject}</Text>
                  </Button>
                </View>
              </HoverCard>

              {!isCollapsed()
                ? group.sessions.map(session => (
                    <SessionRow store={store} session={session} onReady={node=>{
                      if (reveal?.key!==group.key || reveal.chat!==pinKey(session)) return;
                      reveal=undefined;
                      node.focus();
                      node.reveal({vertical:"nearest",animated:false});
                    }}/>
                  ))
                : null}
              {!isCollapsed() && remaining() > 0 ? (
                <Button testID={`more-chats-${group.id}`} accessibilityLabel={more(true)}
                  class="group h-7 flex-row items-center pl-[30px] pr-2 rounded-md hover:bg-accent"
                  onPress={() => {
                    if (!group.nextChat) return;
                    const request={key:group.key,chat:group.nextChat};
                    reveal=request;
                    batches.update(prev => ({ ...prev, [group.key]: group.pages + 1 }));
                    setTimeout(()=>{if (reveal===request) reveal=undefined;},0);
                  }}>
                  <View class="relative flex-1 justify-center">
                    <View class="absolute opacity-60 group-hover:opacity-0 group-focus-visible:opacity-0">
                      <Icon name="moreHorizontal" size={18} tone="muted" />
                    </View>
                    <Text class="text-xs text-muted-foreground opacity-0 group-hover:opacity-60 group-focus-visible:opacity-60">{more()}</Text>
                  </View>
                </Button>
              ) : null}
            </View>
          );
        })
      )}
      {list().naming?<View class="flex-row gap-1 px-2 py-1">
        <Text class="text-xs text-muted-foreground">✻</Text>
        <Text class="text-xs text-muted-foreground">{labels().naming}</Text>
      </View>:
        list().hiddenByWindow.length?<View class="px-2 py-1 gap-1 items-start">
          {list().hiddenByWindow.map(id=>
            <Text class="text-xs text-muted-foreground">{(list().hiddenByWindow.length>1?store.machineDisplayName(id)+" · ":"")+
              (chatView(store,id).window==="7d"?labels().windowEmpty7d:labels().windowEmpty1m)}</Text>)}
          <Button testID="show-all-chats" class="px-1 rounded hover:bg-accent" onPress={showAll}>
            <Text class="text-xs text-foreground underline">{labels().windowShowAll}</Text>
          </Button>
        </View>:null}
      {archiveCount()>0 ? (
        <Button testID="archive-count" accessibilityLabel={archiveLabel()}
          class="group mt-1 flex-row items-center gap-1.5 rounded-md px-2 py-1.5 hover:bg-accent"
          onMouseEnter={()=>archiveHovered.set(true)} onMouseLeave={()=>archiveHovered.set(false)}
          onPress={()=>{archiveHovered.set(false);store.openWorkspacePage("archived");}}>
          <Icon name="archive" size={12} tone={archiveHovered()?"foreground":"muted"}/>
          <Text class="shrink text-xs text-muted-foreground group-hover:text-foreground truncate">{archiveLabel()}</Text>
        </Button>
      ) : null}
    </View>
  );
}
