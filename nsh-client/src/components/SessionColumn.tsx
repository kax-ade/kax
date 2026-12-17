import { TranscriptAnnouncer } from "./transcript/TranscriptAnnouncer";
import { keyLabel } from "../keybindings";
import { PermissionPrompt } from "./transcript/PermissionPrompt";
import { resolveLocale } from "../../../packages/client/src/i18n/locale";
import { AgentTerminal, DiffSummary, SessionViewSwitch } from "./SessionViews";
import { AgentQuestionCard } from "./transcript/AgentQuestionCard";
import { Animated, Clipboard, computed, createMotion, effect, List, keymap, localeSettings, reduceMotion, windowSize, Scroll, signal, Text, View, type ListRef, type ViewRef } from "nsh";
import { terminalAvailability } from "../../../packages/client/src/components/terminalAvailability";
import { spawn } from "../../../packages/client/src/i18n/catalogs/en/spawn";
import { elapsedLabel, formatTurnTimestamp, messageTimestamp, sessionCatalog, sessionCommands, sidebarCatalog, spawnCatalog } from "../locale";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import { BranchDialog } from "./transcript/BranchDialog";
import { RewindDialog } from "./transcript/RewindDialog";
import { ProviderConfirmation, ProviderDraft } from "./transcript/ProviderFork";
import type { TranscriptEntry } from "../types";
import { Button, Menu, MenuItem, MenuSeparator, Popover, Tooltip } from "nsh/base";
import { Input } from "../ui/Input";
import type { KaxStore } from "../store";
import type { TranscriptDisplayItem } from "../transcript";
import { TurnEditsCard } from "./transcript/TurnEditsCard";
import { ImageStrip } from "./transcript/ToolImages";
import { mediaPath } from "../videoMentions";
import { imageMimeType } from "../../../packages/client/src/components/markdown/images";
import { ReplyMarkdown } from "./transcript/ReplyMarkdown";
import { TranscriptLog } from "./transcript/TranscriptLog";
import { attachmentImages, baseName, isDrawnImage, isImageAttachment, isInlineImageMime, partAttachments, splitAttachmentImages, type TurnImage } from "../../../packages/client/src/components/transcript/turnImages";
import { WaitingAgents } from "./transcript/WaitingAgents";
import { BackgroundTasks } from "./transcript/BackgroundTasks";
import type { SessionSummary, VendorName } from "../types";
import { PresenceAvatars } from "./ViewerCard";
import { CommandResult, PromptBubble, SentInput } from "./transcript/PromptBubble";
import { Speaker, speakerFor } from "./transcript/Speaker";
import { Icon } from "../ui/icons";
import { ProviderIcon, providerLabel } from "../ui/ProviderIcon";
import { elapsedMs } from "../../../packages/client/src/components/transcript/elapsed";
import {
  ICON_BTN_24,
  MENU_ITEM_CLASS,
  MENU_POPUP_CLASS,
  MENU_SEP_CLASS,
  TOOLTIP_CLASS,
} from "../ui/tokens";
import { DragSpacer, WindowControls } from "./chrome/WindowControls";
import { summaryCardLayout, SUMMARY_CARD_RESERVE_REM, SUMMARY_CARD_INSET_REM, SUMMARY_CARD_WIDTH_REM } from "../../../packages/client/src/components/summary/summaryModel";
import { summaryCatalog } from "./summary/panel";
import { SummaryCard } from "./summary/SummaryCard";
import { petInstalled,petShown,togglePet } from "./DesktopPet";
import { ComposerCard } from "./transcript/ComposerCard";
import { BlenderSaveCards } from "./transcript/BlenderSaveCards";
import { KeyboardLease } from "./KeyboardLease";
import { DraftPanel } from "./transcript/DraftPanel";
import { RoundNav } from "./transcript/RoundNav";
import { HistoryRound } from "./transcript/HistoryRound";
import { RunningPlan } from "./transcript/RunningPlan";
import { OrphanOutput, ToolRunBlock } from "./transcript/ToolRun";

function ModeBadge(props:{store: KaxStore; chat: SessionSummary; width: number; anchor:()=>ViewRef | null}) {
  const identity = () => JSON.stringify([props.chat.origin,props.chat.machineId,props.chat.sessionId]);
  const opened = signal<string|null>(null);
  const t = ()=>spawnCatalog(props.store.settings().locale).spawnModeChoice;
  const p = ()=>sessionCatalog(props.store.settings().locale).sessionPanel;
  const pty = () => props.chat.mode === "pty";
  const name = () => pty() ? t().optionTerminal : t().optionChat;
  const why = computed(() => {
    const chat = props.chat;
    if (pty()) return "";
    const machine = chat.origin === "relay" ? props.store.remoteMachines().find(m => m.machineId === chat.machineId)
      : props.store.daemonInfo();
    const vendor = chat.vendor;
    if (vendor !== "codex" && vendor !== "gemini" && vendor !== "claude") return "";
    const terminal = terminalAvailability(machine ? {
      ...machine, capabilities: (machine.capabilities ?? []) as VendorName[],
    } : undefined, vendor);
    if (terminal.supported) return "";
    const label = providerLabel(vendor);
    if (terminal.reason === "cli-missing") return p().cliMissing.replaceAll("{{vendor}}",label)+" "+
      (terminal.detail ?? p().cliMissingDetail.replaceAll("{{vendor}}",label));
    return terminal.reason === "no-pty-adapter" ? p().noPtyAdapter.replaceAll("{{vendor}}",label) : t().terminalGated;
  });
  const panelStyle=()=>{
    const {width,height}=windowSize();
    const available=width>24?width-24:320;
    return {width:Math.min(320,Math.max(160,(props.width || 344)-24),available),maxHeight:height>0?height*0.6:320};
  };
  let trigger:ViewRef|undefined;
  let panel:ViewRef|undefined;
  return <Popover placement="bottom" align="start" offset={4} anchor={props.anchor()} margin={12}
    open={opened()===identity()} onOpen={()=>panel?.focus()} onOpenChange={e=>{
      opened.set(e.open?identity():null);
      if (!e.open && e.reason==="cancel") trigger?.focus();
    }}
    popupClass="rounded-md border border-border bg-popover shadow-md overflow-hidden"
    trigger={<Button ref={v=>{trigger=v;}} testID="session-mode-badge" accessibilityState={{expanded:opened()===identity()}} accessibilityLabel={p().modeBadgeAria.replace("{{mode}}",name())}
      class="shrink-0 rounded-md bg-accent px-1.5 py-0.5 hover:bg-row-hover">
      <Text class="text-muted-foreground text-[11px] font-medium">{name()}</Text>
    </Button>}>
    <Scroll ref={v=>{panel=v;}} testID="session-mode-panel" role="group" focusable accessibilityLabel={p().modeBadgePanelAria.replace("{{mode}}",name())}
      style={panelStyle()} contentClass="p-2.5 gap-1.5">
      <View selectable class="gap-1.5">
        <Text class="text-xs text-popover-foreground font-medium">{name()}</Text>
        {(pty() ? [t().costBothViews,t().costChatLag,t().costApprovalDeadline] : [t().chatOnly]).map(note =>
          <Text class="text-xs text-muted-foreground">{"• "+note}</Text>)}
        {why() ? <View class="border-t border-border pt-1.5 gap-0.5">
          <Text class="text-xs text-foreground font-medium">{p().modeWhyHeading}</Text>
          <Text class="text-xs text-muted-foreground">{why()}</Text>
        </View> : null}
      </View>
    </Scroll>
  </Popover>;
}

function HeaderTooltip(props: { label: string }) {
  return (
    <Tooltip placement="bottom" offset={6} class={TOOLTIP_CLASS}>
      <Text class="text-popover-foreground text-xs">{props.label}</Text>
    </Tooltip>
  );
}

function ResponseHeader(props: { store: KaxStore; row: Extract<TranscriptDisplayItem, { kind: "response" }>; onPinnedToggle?: () => void }) {
  const { store, row } = props;
  const running = () => row.latest && store.activeTranscriptDisplay().roundOpen;
  const clock = signal(Date.now());
  effect(() => {
    if (!running()) return;
    clock.set(Date.now());
    const timer = setInterval(() => clock.set(Date.now()), 1000);
    return () => clearInterval(timer);
  });
  const copy=()=>sessionCatalog(store.settings().locale);
  const vendor=()=>row.identity?.vendor ?? store.activeSession()?.vendor;
  const outcome=()=>running()?undefined:row.outcome;
  const verdict=()=>outcome()==="failed"?copy().round.outcomeFailed:outcome()==="cancelled"?copy().round.outcomeCancelled:"";
  const label = () => {
    const ms = row.anchor.kind !== "user" ? undefined : running()
      ? elapsedMs(row.anchor.ts,new Date(clock()).toISOString())
      : row.span?.durationMs ?? elapsedMs(row.anchor.ts,row.span?.endedAt||row.end);
    const pieces=[vendor()?providerLabel(vendor()!):"Assistant", row.identity?.model, row.identity?.reasoningEffort];
    if(ms!==undefined)pieces.push((running()?copy().round.runningFor:copy().round.ranFor)
      .replace("{{duration}}",elapsedLabel(ms,copy())));
    return pieces.filter(Boolean).join(" · ");
  };
  const text=()=> <>
    <ProviderIcon vendor={vendor()??""} working={running()} />
    <Text class={"text-xs shrink min-w-0 "+(outcome()==="failed"?"text-destructive":"text-muted-foreground group-hover:text-foreground")}>{label()}</Text>
    {verdict()?<Text class={"text-xs "+(outcome()==="failed"?"text-destructive":"text-muted-foreground")}>{"· "+verdict()}</Text>:null}
    {row.collapsible?<Text class="text-muted-foreground text-xs opacity-60">{row.expanded?"▾":"▸"}</Text>:null}
  </>;
  const id=(props.onPinnedToggle?"pinned-":"")+"round-header-"+row.anchor.id;
  return (
    <View class="mx-1 pt-4 pb-2 border-b border-border/50">
      {row.collapsible?<Button testID={id} class="group flex-row items-center gap-1.5"
        accessibilityState={{expanded:row.expanded}}
        accessibilityLabel={[label(),verdict(),row.expanded?copy().round.hideWork:copy().round.showWork].filter(Boolean).join(" · ")}
        onPress={() => {props.onPinnedToggle?.();store.toggleRound(row.anchor,running());}}>{text()}</Button>
        :<View testID={id} class="flex-row items-center gap-1.5">{text()}</View>}
    </View>
  );
}

function BranchOrigin(props:{store:KaxStore}) {
  const {store} = props;
  const labels = session.branch;
  const origin = () => store.activeSession()?.branchedFrom;
  const title = () => origin()?.title ?? labels.branchedFromUnknown;
  const label = () => {
    const from = origin()?.vendor;
    const to = store.activeSession()?.vendor;
    return (from === to ? labels.branchedFrom : labels.branchedFromWith)
      .replace("{{from}}",()=>from ?? "").replace("{{to}}",()=>to ?? "").replace("{{title}}",title);
  };
  const source = () => store.listed().find(s => s.sessionId === origin()?.sessionId && s.machineId === origin()?.machineId);
  const open = () => {
    const s = source();
    if (s) store.selectSession(s.sessionId);
  };
  return <View testID="session-branched-from" class="flex-row items-center gap-1 shrink min-w-0 max-w-[384px]">
    <Icon name="split" size={12} tone="muted"/>
    <Button testID="open-branch-source" class="shrink min-w-0 rounded px-0.5 hover:bg-accent" disabled={!source()} onPress={open}
      tooltip={<HeaderTooltip label={label()}/>}
      accessibilityLabel={source() ? labels.branchedFromAria.replace("{{title}}",title) : label()}>
      <Text class="text-muted-foreground text-xs truncate">{label()}</Text>
    </Button>
    {origin()?.truncated ? <View accessibilityLabel={labels.truncated} tooltip={<HeaderTooltip label={labels.truncated}/>}>
      <Icon name="warning" size={13} tone="warn"/>
    </View> : null}
  </View>;
}

function MessageActions(props:{store:KaxStore;entry:TranscriptEntry}) {
  const labels = session.branch;
  const user = props.entry.kind === "user";
  const branchLabel = user ? labels.messageActionUser : labels.messageAction;
  const state = signal<"copied"|"failed"|"idle">("idle");
  const copyLabel = () => state() === "copied" ? labels.copied : state() === "failed" ? labels.copyFailed : labels.copy;
  effect(()=>{
    if (state() === "idle") return;
    const timer = setTimeout(()=>state.set("idle"),state() === "failed" ? 3000 : 1500);
    return ()=>clearTimeout(timer);
  });
  const copy = async () => {
    try { state.set(await Clipboard.writeText(props.entry.text) === "failed" ? "failed" : "copied"); }
    catch { state.set("failed"); }
  };
  const sent = new Date(typeof props.entry.ts==="string"?Date.parse(props.entry.ts):NaN);
  const stamp=(full:boolean)=>{
    const locale=resolveLocale(props.store.settings().locale,localeSettings().languages);
    return messageTimestamp(sent,locale,full);
  };
  const fullTime=computed(()=>user && Number.isFinite(sent.getTime())?stamp(true):"");
  return <View class={"flex-row flex-wrap items-center min-h-6 gap-0.5 "+(user ?
    "self-end opacity-0 group-hover:opacity-100 group-focus-within:opacity-100" : "")}>
    {fullTime() ?
      <View focusable testID={"message-sent-"+props.entry.seq} accessibilityLabel={fullTime()}
        tooltip={<HeaderTooltip label={fullTime()}/>} class="mr-1.5 rounded focus-visible:bg-accent">
        <Text class="text-xs text-muted-foreground">{stamp(false)}</Text>
      </View> : null}
    {props.entry.text ? <Button class={ICON_BTN_24} accessibilityLabel={copyLabel()} onPress={copy}
      tooltip={<HeaderTooltip label={copyLabel()}/>}>
      <Icon name={state() === "copied" ? "check" : "copy"} size={14} tone="muted"/>
    </Button> : null}
    {state() === "failed" ? <Text class="text-xs text-destructive">{labels.copyFailed}</Text> : null}
    {user && props.entry.branchPoint && props.store.rewind.available()?<Button class={ICON_BTN_24}
      testID={"message-rewind-"+props.entry.seq} accessibilityLabel={session.rewind.messageAction}
      tooltip={<HeaderTooltip label={session.rewind.messageAction}/>} onPress={()=>props.store.rewind.open(props.entry.branchPoint!)}>
      <Icon name="refresh" size={14} tone="muted"/>
    </Button>:null}
    {props.store.branch.available() ? <Button class={ICON_BTN_24} accessibilityLabel={branchLabel}
      tooltip={<HeaderTooltip label={branchLabel}/>} onPress={()=>props.store.branch.open(props.entry)}>
      <Icon name="split" size={14} tone="muted"/>
    </Button> : null}
  </View>;
}

// As in Tauri responseReveal.ts, attach replay and the current roster are
// already seen. Only newly appended live replies may enter the reveal window.
function liveReplies(store: KaxStore) {
  let owner:string|undefined;
  let high=0;
  const recent=signal(new Map<TranscriptEntry,{until:number;started:boolean}>());
  effect(()=>{
    const session=store.activeSession();
    const key=session?.state==="alive" && !store.draftMode() && !store.roundHistory.opening() &&
      store.sessionView.kind()==="chat" && !reduceMotion() ? store.chatKey() : undefined;
    const state=store.activeTranscript();
    const next=Math.max(session?.lastSeq??0,state.lastSeq);
    if (!key && !owner) return;
    if (!key || key!==owner) {
      owner=key;
      high=next;
      recent.set(new Map());
      return;
    }
    // The reducer replaces a streamed entry on append but retains its
    // original branch point. Never re-cover previously delivered words.
    const additions:TranscriptEntry[]=[];
    for(let i=state.entries.length-1;i>=0;i--){
      const entry=state.entries[i];
      if(entry.seq<=high)break;
      if(entry.kind==="assistant" && entry.branchPoint?.space==="live" &&
        entry.branchPoint.seq===entry.seq) additions.push(entry);
    }
    high=Math.max(high,next);
    if(additions.length)recent.update(previous=>{
      const next=new Map(previous);
      const until=performance.now()+800;
      for(const entry of additions) next.set(entry,{until,started:false});
      return next;
    });
  });
  effect(()=>{
    const rows=recent();
    if(!rows.size)return;
    const deadline=Math.min(...Array.from(rows.values(),row=>row.until));
    const timer=setTimeout(()=>recent.set(new Map([...rows].filter(([,row])=>row.until>deadline))),Math.max(0,deadline-performance.now()));
    return ()=>clearTimeout(timer);
  });
  return (entry:TranscriptEntry)=>recent().get(entry);
}

// Sweep a noninteractive cover over a single, fully laid-out Markdown view.
// Invert Tauri's 250% mask: its 45–55% fade travels 150% of the row height.
function ReplyReveal(props:{ticket:{until:number;started:boolean}}) {
  // A virtualized row can remount during its own animation.
  const ticket=props.ticket;
  if(ticket.started)return null;
  ticket.started=true;
  const height=signal(0);
  const motion=createMotion({initial:{translateY:-0.375}});
  const offset=computed(()=>Animated.multiply(motion.translateY,height()));
  const duration=Math.min(550,ticket.until-performance.now()-250);
  if(duration<=0)return null;
  void motion.play({keyframes:{translateY:[-0.375,1.125]},duration,easing:"easeOut"});
  return <View testID="reply-reveal" class="absolute inset-0 overflow-hidden pointer-events-none"
    accessibilityElementsHidden onLayout={e=>height.set(e.bounds.size.height)}>
    <View class="absolute left-0 right-0 top-0 bg-background" style={{height:"150%",
      transform:[{translateY:offset()}],maskImage:height()?"linear-gradient(180deg, transparent 0%, white 16.667%)":undefined}}/>
  </View>;
}

function DisplayRow(props: { reveal:ReturnType<typeof liveReplies>; store: KaxStore; item: () => TranscriptDisplayItem }) {
  const { store, item } = props;
  const host=computed(()=>!!store.activeSession()?.origin);

  return (
    <View class={item().kind === "response" ? "px-4 py-1 w-full items-center bg-background" : "px-4 py-1 w-full items-center"}>
      <View class="w-full max-w-[800px]">
        {(() => {
          const cur = item();
          if(cur.kind==="history")return <HistoryRound store={store} preview={cur.preview} part={cur.part}/>;
          if (cur.kind === "activity") return <RunningPlan store={store}/>;
          if (cur.kind === "waiting") return <WaitingAgents store={store} agents={cur.agents}/>;
          if (cur.kind === "tasks") return <BackgroundTasks store={store} tasks={cur.tasks}/>;
          if (cur.kind === "screen") {
            const label = session.screenControl.active.replace("{{tool}}",()=>cur.tool);
            return <View testID="screen-control" accessible accessibilityLabel={label} accessibilityLiveRegion="polite"
              class="mt-4 flex-row items-center gap-2 px-1">
              <View class={"h-1.5 w-1.5 rounded-full bg-warn"+(reduceMotion()?"":" animate-pulse")}/>
              <Text class="text-muted-foreground text-xs flex-1 truncate">{label}</Text>
            </View>;
          }
          if (cur.kind === "turn_edits") return <TurnEditsCard store={store} turn={cur.turn} anchor={cur.anchor}/>;
          if (cur.kind==="turn_images") {
            const images=host()?cur.images:cur.images.filter(image=>image.kind==="inline");
            if (!images.length) return null;
            return <View class="mt-2 px-1 gap-1.5">
            <Text class="text-xs font-medium text-muted-foreground">
              {(images.length===1 ? sessionCatalog(store.settings().locale).images.stripHeading_one : sessionCatalog(store.settings().locale).images.stripHeading_other)
                .replace("{{count}}",String(images.length))}
            </Text>
            <ImageStrip store={store} id={cur.id} images={images} label={sessionCatalog(store.settings().locale).images.stripLabel}/>
          </View>;
          }
          if (cur.kind === "response") return <ResponseHeader store={store} row={cur} />;
          if (cur.kind === "time_divider") {
            return (
              <View class="py-2 items-center">
                <Text class="text-muted-foreground text-[11px]">{formatTurnTimestamp(cur.at,store.settings().locale)}</Text>
              </View>
            );
          }

          if (cur.kind === "tool_run") {
            return (
              <ToolRunBlock store={store} run={cur} />
            );
          }

          const entry = cur.entry;
          if (entry.log) return <TranscriptLog store={store} log={entry.log} identity={entry.disclosureKey??entry} id={entry.id}/>;
          if (entry.kind === "user") {
            const turn = computed(()=>speakerFor(store,entry));
            if (entry.automationOrigin==="reply_command") return <View class="group w-full items-end gap-1 py-1">
              <Speaker store={store} entry={entry} turn={turn()}/>
              <CommandResult entry={entry}/>
              <MessageActions store={store} entry={entry}/>
            </View>;
            const held = !!entry.mentions?.length;
            const sent=held || !host() ? {text:entry.text,paths:[]} : splitAttachmentImages(entry.text);
            const cwd=store.activeSession()?.cwd??"";
            const paths=new Set<string>();
            const images:TurnImage[]=[];
            for (const path of sent.paths) {
              const resolved=mediaPath(path,cwd)??path;
              if (paths.has(resolved)) continue;
              paths.add(resolved);
              images.push({kind:"file",path,key:"attachment:"+path,name:baseName(path)});
            }
            const carried=partAttachments(entry.providerMetadata);
            const files=carried.filter(a=>{
              if (!a.path || !host() || !isImageAttachment(a)) return !isDrawnImage(a);
              const resolved=mediaPath(a.path,cwd);
              if (!resolved || (!isInlineImageMime(a.mediaType) && !imageMimeType(a.path))) return true;
              if (!paths.has(resolved)) {
                paths.add(resolved);
                images.push({kind:"file",path:a.path,key:"attachment:"+a.path,name:a.name??baseName(a.path),
                  mime:isInlineImageMime(a.mediaType)?a.mediaType.toLowerCase():undefined});
              }
              return false;
            });
            images.push(...attachmentImages(carried,entry.id,sessionCatalog(store.settings().locale).images.attachments));
            return (
              <View class="group w-full items-end gap-0.5 py-1">
                <Speaker store={store} entry={entry} turn={turn()}/>
                {sent.text?<PromptBubble store={store} entry={entry} text={sent.text} mine={turn().mine}/>:null}
                {images.length || files.length?<View class="max-w-[85%]" style={{width:Math.max(files.length?480:0,images.length*160-8)}}>
                  <ImageStrip store={store} id={"user-"+entry.id} images={images} files={files} label={sessionCatalog(store.settings().locale).images.attachments}/>
                </View>:null}
                {held ? <Text class="text-xs italic text-muted-foreground">{session.mentions.heldNotice}</Text> : null}
                {cur.sent?<SentInput store={store} turn={entry} id={entry.id} sent={cur.sent}/>:null}
                <MessageActions store={store} entry={entry}/>
              </View>
            );
          }

          if (entry.kind === "assistant") {
            const ticket=computed(()=>props.reveal(entry));
            return (
              <View class="px-1 py-1.5 gap-1">
                <View class="relative">
                  <ReplyMarkdown store={store} text={entry.text} entry={entry}/>
                  {ticket()?<ReplyReveal ticket={ticket()!}/>:null}
                </View>
                <MessageActions store={store} entry={entry}/>
              </View>
            );
          }

          if (entry.kind === "tool_result") return <OrphanOutput store={store} entry={entry}/>;

          if (entry.kind === "subagent") {
            return (
              <View class="px-3 py-2 rounded-md bg-background/70 border border-border flex-row items-center justify-between gap-2">
                <View class="flex-1 gap-0.5">
                  <Text class="text-foreground text-xs font-semibold">
                    {`Subagent · ${entry.title || "Worker"}`}
                  </Text>
                  <Text class="text-muted-foreground text-xs line-clamp-2">{entry.text}</Text>
                </View>
                {entry.subagentSessionId ? (
                  <Button
                    testID={`inspect-subagent-${entry.subagentSessionId}`}
                    class="px-2.5 py-1 rounded-md bg-primary hover:bg-primary/90"
                    onPress={() =>
                      store.openSubagentInReference(entry.subagentSessionId!, entry.title)
                    }
                  >
                    <Text class="text-primary-foreground text-xs font-medium">Inspect</Text>
                  </Button>
                ) : null}
              </View>
            );
          }

          if (entry.kind === "error") {
            return (
              <View selectable class="px-3 py-2 rounded-md bg-destructive/15 gap-0.5">
                <Text class="text-destructive text-xs font-semibold">Error</Text>
                <Text class="text-destructive text-xs">{entry.text}</Text>
              </View>
            );
          }

          return (
            <View class="px-2 py-0.5">
              <Text class="text-muted-foreground text-xs">{entry.text}</Text>
            </View>
          );
        })()}
      </View>
    </View>
  );
}

/**
 * Session Column (I1) matching Tauri `SessionPanel.tsx` + `SessionHeader.tsx` 1:1:
 * - Floating `rounded-lg bg-card` card (no harsh outer border)
 * - 40px hoisted `SessionHeader` with inline-editable title, `DragSpacer`, compact
 *   `SessionModeBadge` popover menu, `SummaryToggle`, `FolderOpen`, Split Reference,
 *   `...` More actions menu, circular `PresenceAvatars`, and right-hand `WindowControls`
 * - Working `RoundNav` dot rail wired to `<List ref>` `scrollToIndex` + `onViewableItemsChange`
 * - True `onLayout`-measured width for `SummaryCard` pinning (>= 1144px) vs floating overlay
 * - Centered `DraftPanel` ("What are we working on?") / unified docked `ComposerCard`
 */
export function SessionColumn(props: { store: KaxStore }) {
  const { store } = props;
  const copy=()=>sessionCatalog(store.settings().locale);
  const commands=()=>sessionCommands(store.settings().locale);
  const rail=()=>sidebarCatalog(store.settings().locale).project.workspaceRail;
  const reveal=liveReplies(store);
  const visibleRows = signal<number[]>([]);
  const visibleRounds = computed(() => {
    const { items, roundDisplayIndices } = store.activeTranscriptDisplay();
    const current = new Set<number>();
    let round = -1;
    for (const i of visibleRows()) {
      while (roundDisplayIndices[round + 1] <= i) round++;
      if (round >= 0 && items[i] && items[i].kind !== "time_divider") current.add(round);
    }
    return current;
  });
  const firstVisible = signal(0);
  effect(() => {
    store.selectedSessionId();
    firstVisible.set(0);
    visibleRows.set([]);
  });
  const pinnedResponse = computed(() => {
    const display = store.activeTranscriptDisplay();
    // Derive the header from the viewport, even while the nav selection
    // is catching up after a jump or a new chunk of replay.
    for (let i = firstVisible(); i >= 0; i--) {
      const row = display.items[i];
      if (!row || row.kind === "time_divider" || (row.kind === "entry" && row.entry.kind === "user")) return;
      if (row.kind==="history") {
        if (row.part==="prompt" || (row.part==="answer" && i<firstVisible())) return;
        if (row.part==="header") return row;
      }
      if (row.kind === "response") return i > 0 || firstVisible() > 0 ? row : undefined;
    }
  });
  const measuredPaneWidth = signal<number>(0);
  const header = signal<ViewRef|null>(null);
  const paneHeight = signal(720);
  const titleEdit=signal<{initial:string;value:string;owner:string}|null>(null);
  const displayTitle=computed(()=>{
    const sess=store.activeSession();
    return sess?store.sessionTitle(sess):"";
  });
  const titleDraft=()=>titleEdit()?.value ?? displayTitle();
  let transcriptListRef: ListRef | undefined;
  let wheel:{delta:number}|undefined;
  effect(()=>{
    store.selectedSessionId();
    wheel=undefined;
    return ()=>{wheel=undefined;};
  });
  async function scrollFromRail(delta:number) {
    const list=transcriptListRef;
    if(!list)return;
    if(wheel){wheel.delta+=delta;return;}
    const pending=wheel={delta};
    try {
      // The virtualized list can open at the end or resize without emitting
      // a scroll event. Anchor to its actual first row on every wheel burst.
      const at=await list.measureScrollPosition();
      if(at && list===transcriptListRef && wheel===pending)
        list.scrollToIndex({index:at.index,viewOffset:-at.offset-pending.delta,animated:false});
    } catch {
      // The native list can disappear during a session or pane switch.
    } finally {if(wheel===pending)wheel=undefined;}
  }

  // Focus alone must not freeze a placeholder while the replay is arriving.
  effect(()=>{
    const edit=titleEdit();
    if (!edit) return;
    if (edit.owner!==store.chatKey() || store.draftMode() ||
        (edit.initial!==displayTitle() && edit.value.trim()===edit.initial.trim())) titleEdit.set(null);
  });

  function commitTitleRename() {
    const edit=titleEdit();
    titleEdit.set(null);
    const sess = store.activeSession();
    if (!sess || !edit || edit.owner!==store.chatKey()) return;
    const next=edit.value.trim();
    if (!next || next===edit.initial.trim() || next===displayTitle()) return;
    store.renameSession(sess, next);
  }

  function jumpToRound(roundIdx: number) {
    wheel=undefined;
    const indices = store.activeTranscriptDisplay().roundDisplayIndices;
    const targetItemIndex = indices[roundIdx];
    if (typeof targetItemIndex === "number" && transcriptListRef) {
      try {
        transcriptListRef.scrollToIndex({
          index: targetItemIndex,
          animated: true,
          viewPosition: 0.05,
        });
      } catch {
        // Ignore out-of-range in rapid transcript updates
      }
    }
  }

  // NSH currently hosts one live chat panel. Reserve the grouped column even
  // when closed so the transcript and composer stay put across toggles.
  const summaryLayout = computed(() => summaryCardLayout(measuredPaneWidth(), 1));
  const railWidth = 28; // RoundNav's w-7; balance it when centering the conversation alone.
  const summaryReserve = () => summaryLayout()==="grouped" ? SUMMARY_CARD_RESERVE_REM*16 :
    summaryLayout()==="centered" ? railWidth : 0;
  const summaryRight = () => summaryLayout()==="grouped"
    ? Math.max(16, (measuredPaneWidth()-800-railWidth-summaryReserve())/2)
    : SUMMARY_CARD_INSET_REM*16;
  const hasSummary = computed(()=>!!store.activeSession() && !store.draftMode());
  const summaryOpen = computed(() => measuredPaneWidth()>0 && hasSummary() &&
    store.settings().summaryCard[summaryLayout()==="popover"?"narrow":"wide"]);
  const pinnedSummary = computed(()=>summaryLayout()!=="popover" && summaryOpen());
  const summaryLabel = () => {
    const card=summaryCatalog(store.settings().locale).card;
    const label=summaryOpen()?card.hide:card.show;
    return store.roundHistory.reading()?label+" ("+card.readingHistory+")":label;
  };
  const summaryHeight = signal(640);
  let summaryTrigger: ViewRef | null = null;
  let summaryPopup: ViewRef | null = null;
  let focusSummary = false;
  let returnSummaryFocus = false;
  function summaryButton(onPress?:()=>void) {
    return <Button ref={node=>{summaryTrigger=node;}} testID="summary-toggle-btn" accessibilityLabel={summaryLabel()}
      accessibilityState={{expanded:summaryOpen()}} tooltip={<HeaderTooltip label={summaryLabel()}/>}
      class={"relative "+(summaryOpen()?"w-6 h-6 rounded-md bg-accent items-center justify-center":ICON_BTN_24)}
      onPress={onPress}>
      <Icon name="listTodo" size={14} tone={summaryOpen()?"foreground":"muted"}/>
      {store.roundHistory.reading()?<View testID="summary-toggle-reading"
        class={"pointer-events-none absolute right-0.5 top-0.5 w-1.5 h-1.5 rounded-full bg-primary"+(reduceMotion()?"":" animate-pulse")}/>:null}
    </Button>;
  }

  const compactHeader = computed(
    () => measuredPaneWidth() > 0 && measuredPaneWidth() < 560,
  );

  const narrowHeader = computed(
    () => measuredPaneWidth() > 0 && measuredPaneWidth() < 440,
  );

  const tree = store.headerTree;
  const foldTree = () => measuredPaneWidth()>0 && measuredPaneWidth()<760;
  const titleMaxWidth = () => tree.ref() && measuredPaneWidth()>0 && !narrowHeader() ? Math.max(64,Math.min(320,measuredPaneWidth()-(foldTree()?360:660))) :
    (narrowHeader() ? 110 : compactHeader() ? 200 : 480);

  return (
    <View
      testID="workspace-session-column"
      class="relative flex-1 bg-background rounded-lg flex-col overflow-hidden"
      onLayout={(e) => {
        if (e.bounds.size.width > 0) {
          measuredPaneWidth.set(e.bounds.size.width);
          if (e.bounds.size.height > 0) paneHeight.set(e.bounds.size.height);
        }
      }}
    >
      {/* Hoisted 40px SessionHeader matching `packages/client/src/components/SessionHeader.tsx` */}
      <View ref={node=>header.set(node)} class="h-10 pl-3 bg-background flex-row items-center gap-1 overflow-hidden">
        {store.sidebarHidden() ? (
          <Button
            testID="header-restore-sidebar-btn"
            accessibilityLabel={rail().showSidebarAria}
            tooltip={<HeaderTooltip label={rail().showSidebarTitle+" ("+keyLabel(store.settings(),"toggleSidebar")+")"} />}
            class={ICON_BTN_24}
            onPress={() => store.toggleSidebar()}
          >
            <Icon name="panelLeft" size={15} tone="muted" />
          </Button>
        ) : null}

        {/* A draft belongs to the machine selected for the new chat. */}
        {!store.draftMode() && store.activeSession() ? (
          <View class="relative shrink min-w-0" style={{maxWidth:titleMaxWidth()}}>
            {/* Size the edit field with the actual glyphs, including CJK and emoji. */}
            <Text accessible={false} class="pointer-events-none opacity-0 px-4 py-0.5 text-base font-semibold truncate">{titleDraft() || " "}</Text>
            <Input
              testID="active-session-title"
              accessibilityLabel={copy().sessionHeader.nameAria}
              class="absolute inset-0 px-1.5 py-0.5 rounded-md bg-transparent hover:bg-accent focus:bg-accent text-foreground text-base font-semibold tracking-tight"
              value={titleDraft()}
              disabled={!!store.filing.reason(store.activeSession()!,true)}
              onChange={e=>titleEdit.set({initial:titleEdit()?.initial ?? displayTitle(),value:e.value,owner:store.chatKey()})}
              onBlur={() => commitTitleRename()}
              onSubmit={() => commitTitleRename()}
            />
          </View>
        ) : (
          <Text
            testID="active-session-title"
            style={{maxWidth:titleMaxWidth()}}
            class="shrink text-foreground text-base font-semibold tracking-tight px-1 truncate"
          >
            {store.draftMode() ? spawn.draft.tabTitle.replace("{{machine}}",()=>
              store.machineDisplayName(store.draftMachine(),store.spawnOrigin())) : "Kax"}
          </Text>
        )}

        {!store.draftMode() && store.activeSession() ?
          <ModeBadge store={store} chat={store.activeSession()!} width={measuredPaneWidth()} anchor={header}/> : null}

        {/* Window DragSpacer between title and right-side actions (`SessionHeader.tsx:304`) */}
        <DragSpacer id="session-drag"/>

        {store.draftMode()?<Button testID="draft-close" accessibilityLabel={spawn.draft.discard}
          tooltip={<HeaderTooltip label={spawn.draft.discard}/>} class={ICON_BTN_24+" mr-2"}
          onPress={store.cancelDraft}>
          <Icon name="x" size={14} tone="muted"/>
        </Button>:
        <View class="flex-row items-center gap-1 pr-2">
          {store.activeSession()?.suspension ?
            <View tooltip={<HeaderTooltip label={store.activeSession()?.suspension?.reason === "rewound" ?
              copy().rewind.suspended : copy().providerFork.suspended}/>}>
              <Text class="text-muted-foreground text-xs">{copy().providerFork.suspendedLabel}</Text>
            </View> : null}
          {store.activeSession()?.branchedFrom ? <BranchOrigin store={store}/> : null}
          {tree.ref() && !narrowHeader()?<View class="max-w-[140px] shrink" tooltip={<HeaderTooltip label={tree.ref()}/>}>
            <Text class="text-xs text-muted-foreground truncate">{tree.ref()}</Text>
          </View>:null}
          {!foldTree()?tree.actions().map(action=>
            <Button testID={"tree-"+action.action} class="px-1 py-1 rounded hover:bg-accent"
              disabled={!!tree.reason() || tree.busy()} onPress={action.run}
              tooltip={tree.reason()?<HeaderTooltip label={tree.reason()!}/>:undefined}>
              <Text class="text-xs text-foreground">{action.label}</Text>
            </Button>):null}

          {hasSummary() ? summaryLayout()==="popover" ? (
            <Popover placement="bottom" align="end" offset={6} margin={8} open={summaryOpen()}
              onOpenChange={e=>{
                focusSummary=e.open && e.reason==="triggerPress";
                returnSummaryFocus=!e.open && (e.reason==="cancel" || e.reason==="triggerPress");
                store.setSummaryOpen("narrow",e.open);
              }}
              onOpen={()=>{
                if (focusSummary) summaryPopup?.focus();
                focusSummary=false;
              }}
              onClose={()=>{
                if (returnSummaryFocus) summaryTrigger?.focus();
                returnSummaryFocus=false;
              }}
              onPosition={e=>summaryHeight.set(Math.min(640,e.available.height))}
              popupStyle={{width:SUMMARY_CARD_WIDTH_REM*16,maxHeight:summaryHeight()}}
              trigger={summaryButton()}>
              <View ref={node=>{summaryPopup=node;}} focusable class="shrink">
                <SummaryCard store={store} onClose={()=>{
                  returnSummaryFocus=true;
                  store.setSummaryOpen("narrow",false);
                }}/>
              </View>
            </Popover>
          ) : summaryButton(()=>store.setSummaryOpen("wide",!summaryOpen())) : null}

          {/* FolderOpen button (`SessionHeader.tsx:350`, folds into `...` below 560px) */}
          {!compactHeader() && store.workspaceFiles() ? (
            <Button
              testID="open-files-btn"
              accessibilityLabel={copy().sessionHeader.files}
              tooltip={<HeaderTooltip label={copy().sessionHeader.files} />}
              class={ICON_BTN_24}
              onPress={store.openWorkspaceFiles}
            >
              <Icon name="folderOpen" size={14} tone="muted" />
            </Button>
          ) : null}

          {/* Split Reference toggle icon button (folds into `...` below 560px) */}
          {!compactHeader() && !store.hasReferenceColumn() ? (
            <Button
              testID="open-previewer-btn"
              accessibilityLabel={commands().preview}
              tooltip={<HeaderTooltip label={commands().preview+" ("+keymap.label("mod+\\")+")"} />}
              class={ICON_BTN_24}
              onPress={() => store.openPreviewPlaceholder()}
            >
              <Icon name="split" size={14} tone="muted" />
            </Button>
          ) : null}

          {/* MoreHorizontal `...` actions menu (`SessionHeader.tsx:373`) */}
          <Menu
            placement="bottom"
            align="end"
            offset={4}
            popupClass={`w-52 ${MENU_POPUP_CLASS}`}
            trigger={
              <Button
                testID="session-header-more"
                accessibilityLabel={copy().branch.headerMenuAria}
                tooltip={<HeaderTooltip label={copy().branch.headerMenuAria} />}
                class={ICON_BTN_24}
              >
                <Icon name="moreHorizontal" size={14} tone="muted" />
              </Button>
            }
          >
            {foldTree()?tree.actions().map(action=>
              <MenuItem testID={"tree-menu-"+action.action} class={MENU_ITEM_CLASS}
                tooltip={tree.reason()?<HeaderTooltip label={tree.reason()!}/>:undefined}
                disabled={!!tree.reason() || tree.busy()} onSelect={action.run}>
                <Text class="text-xs text-popover-foreground">{action.label}</Text>
              </MenuItem>):null}
            {petInstalled(store)?<MenuItem testID="pet-visibility" class={MENU_ITEM_CLASS} onSelect={()=>togglePet(store)}>
              <Icon name={petShown(store)?"check":"circle"} size={14}/>
              <Text class="text-xs text-popover-foreground">Desktop Pet</Text>
            </MenuItem>:null}
            {compactHeader() && store.workspaceFiles() ? (
              <MenuItem
                testID="open-files-menu"
                class={MENU_ITEM_CLASS}
                onSelect={store.openWorkspaceFiles}
              >
                <Icon name="folderOpen" size={14} tone="muted" />
                <Text class="text-popover-foreground text-xs flex-1">{copy().sessionHeader.files}</Text>
              </MenuItem>
            ) : null}

            {compactHeader() && !store.hasReferenceColumn() ? (
              <MenuItem
                class={MENU_ITEM_CLASS}
                onSelect={() => store.openPreviewPlaceholder()}
              >
                <Icon name="split" size={14} tone="muted" />
                <Text class="text-popover-foreground text-xs flex-1">{commands().preview}</Text>
              </MenuItem>
            ) : null}

            <MenuItem
              testID="open-diff-btn"
              class={MENU_ITEM_CLASS}
              onSelect={() => store.openDiffInReference(null)}
            >
              <Icon name="gitBranch" size={14} tone="muted" />
              <Text class="text-popover-foreground text-xs flex-1">{commands().diff}</Text>
              <Text class="text-muted-foreground text-[10px]">{keymap.label("mod+g")}</Text>
            </MenuItem>

            <MenuItem
              testID="open-terminal-btn"
              disabled={store.connectionState() !== "connected" && store.relayState() !== "connected"}
              class={MENU_ITEM_CLASS}
              onSelect={() => void store.openTerminalInReference()}
            >
              <Icon name="terminal" size={14} tone="muted" />
              <Text class="text-popover-foreground text-xs flex-1">{commands().terminal}</Text>
              <Text class="text-muted-foreground text-[10px]">{keymap.label("mod+j")}</Text>
            </MenuItem>

            {store.activeSession() ? (
              <>
                <MenuSeparator class={MENU_SEP_CLASS} />
                {store.branch.available() ? <MenuItem testID="session-branch" class={MENU_ITEM_CLASS}
                  onSelect={()=>store.branch.open()}>
                  <Icon name="split" size={14} tone="muted"/>
                  <Text class="text-popover-foreground text-xs flex-1">{copy().branch.headerFromHere}</Text>
                </MenuItem> : null}
                <MenuItem
                  testID="interrupt-btn"
                  destructive
                  class={MENU_ITEM_CLASS}
                  onSelect={() => store.interruptActiveSession()}
                >
                  <Icon name="stop" size={14} tone="destructive" />
                  <Text class="text-destructive text-xs flex-1">{commands().stop}</Text>
                </MenuItem>
                <MenuItem
                  testID="session-header-archive"
                  class={MENU_ITEM_CLASS}
                  disabled={!!store.filing.reason(store.activeSession()!)}
                  onSelect={() => {
                    const row=store.activeSession();
                    if (!row) return;
                    if (row.done) store.unarchiveSession(row);
                    else store.archiveSession(row);
                  }}
                >
                  <Icon name="archive" size={14} tone="muted" />
                  <Text class="text-popover-foreground text-xs flex-1">{store.activeSession()?.done ? commands().restore : commands().archive}</Text>
                </MenuItem>
                <MenuSeparator class={MENU_SEP_CLASS} />
                <MenuItem testID="session-close" class={MENU_ITEM_CLASS} onSelect={()=>store.openWorkspacePage("home")}>
                  <Icon name="x" size={14} tone="muted"/>
                  <Text class="text-popover-foreground text-xs flex-1">{copy().sessionHeader.closeInMenu}</Text>
                  <Text class="text-muted-foreground text-[10px]">{keyLabel(store.settings(),"closeSession")}</Text>
                </MenuItem>
              </>
            ) : null}
          </Menu>

          {/* Circular PresenceAvatars (`PresenceAvatars.tsx`, hidden below 440px) */}
          {!narrowHeader() && store.activeViewers().length > 0 ? (
            <PresenceAvatars store={store}/>
          ) : null}
        </View>}

        {/* Right-hand WindowControls when SessionColumn owns the top-right edge */}
        {!store.hasReferenceColumn() ? <WindowControls store={store}/> : null}
      </View>

      {/* Main Session Body: Inline DraftPanel OR Live Transcript + RoundNav + SummaryCard */}
      {tree.error()?<View class="mx-3 flex-row items-center gap-2">
        <Text role="alert" class="flex-1 text-xs text-destructive">{tree.error()}</Text>
        <Button accessibilityLabel={copy().longConversation.dismiss} class={ICON_BTN_24} onPress={tree.dismiss}>
          <Icon name="x" size={12} tone="muted"/>
        </Button>
      </View>:null}
      {!store.draftMode() ? <SessionViewSwitch view={store.sessionView}/> : null}
      {store.draftMode() ? (
        <DraftPanel store={store} />
      ) : store.sessionView.kind()==="diff" ? (
        <DiffSummary view={store.sessionView}/>
      ) : store.sessionView.kind()==="terminal" ? (
        <AgentTerminal store={store}/>
      ) : (
        <View class="relative flex-1 flex-col">
          {/* Workspace info notice */}
          {store.workspaceNotice() ? (
            <View class="mx-4 mt-2 px-3 py-1.5 rounded-md bg-accent flex-row items-center justify-between gap-2">
              <Text class="text-foreground text-xs flex-1">{store.workspaceNotice()}</Text>
              <Button
                class={ICON_BTN_24}
                onPress={() => store.workspaceNotice.set(null)}
              >
                <Icon name="x" size={12} tone="muted" />
              </Button>
            </View>
          ) : null}

          {/* Center Transcript Row: RoundNav + Virtualized List + optional pinned SummaryCard */}
          <View class="relative flex-1 flex-row" style={{paddingRight:summaryReserve()}}>
            <TranscriptAnnouncer store={store}/>
            <RoundNav
              locale={store.settings().locale}
              rounds={() => store.activeTranscriptDisplay().rounds}
              visibleRounds={visibleRounds}
              running={() => store.activeTranscriptDisplay().roundOpen}
              onSelectRound={(idx) => jumpToRound(idx)}
              chat={store.selectedSessionId()}
              onWheel={delta=>void scrollFromRail(delta)}
            />

            <View class="relative flex-1 flex-col">
              <List
                testID="transcript-list"
                ref={(node) => {
                  transcriptListRef = node;
                }}
                class="flex-1"
                contentClass="py-3 gap-1"
                each={store.activeTranscriptDisplay().items}
                {...(store.blenderTarget()?{footer:<BlenderSaveCards store={store}/>}:{})}
                keyExtractor={(item) => item.id}
                initialScrollAtEnd
                onViewableItemsChange={(e) => {
                  const rows = e.viewableItems.map(item => item.index).sort((a, b) => a - b);
                  firstVisible.set(rows[0] ?? 0);
                  visibleRows.set(rows);
                }}
                empty={
                  <View class="flex-1 items-center justify-center p-10 gap-2">
                    {store.roundHistory.opening()?<>
                      <Text accessibilityLiveRegion="polite" class="text-muted-foreground text-sm">
                        {store.roundHistory.opening()==="delayed"?copy().transcript.openDelayed:copy().transcript.loading}
                      </Text>
                      {store.roundHistory.opening()==="delayed"?
                        <Button testID="history-retry-opening" class="rounded border border-border px-2 py-1 hover:bg-accent"
                          onPress={()=>store.roundHistory.reload()}>
                          <Text class="text-sm text-foreground">{copy().transcript.retryOpen}</Text>
                        </Button>:null}
                    </>:<>
                    <Text class="text-foreground text-base font-semibold">
                      {store.activeSession()
                        ? "No messages yet"
                        : "What are we working on?"}
                    </Text>
                    <Text class="text-muted-foreground text-xs">
                      {store.activeSession()
                        ? "Send a message below to continue this conversation."
                        : "Start a new chat or select a conversation from the sidebar."}
                    </Text>
                    {!store.activeSession() ? (
                      <View class="pt-2">
                        <Button
                          class="px-3 py-1.5 rounded-md bg-primary hover:bg-primary/90"
                          onPress={() => store.openNewChatDraft()}
                        >
                          <Text class="text-primary-foreground text-xs font-semibold">
                            New chat
                          </Text>
                        </Button>
                      </View>
                    ) : null}
                    </>}
                  </View>
                }
              >
                {(item) => <DisplayRow store={store} reveal={reveal} item={item} />}
              </List>
              {pinnedResponse() ? (
                <View class="absolute top-0 left-0 right-0 px-4 py-1 items-center bg-background">
                  <View class="w-full max-w-[800px]">
                    {(() => {
                      const row=pinnedResponse();
                      if (!row) return null;
                      const anchor=()=>{
                        const index=store.activeTranscriptDisplay().items.indexOf(row);
                        if(index<0)return;
                        wheel=undefined;
                        transcriptListRef?.scrollToIndex({index,animated:false});
                      };
                      return row.kind==="history"
                        ? <HistoryRound store={store} preview={row.preview} part="header" onPinnedToggle={anchor}/>
                        : <ResponseHeader store={store} row={row} onPinnedToggle={anchor}/>;
                    })()}
                  </View>
                </View>
              ) : null}

              <AgentQuestionCard store={store} maxHeight={paneHeight()/2}/>
              <PermissionPrompt store={store}/>
              <KeyboardLease store={store}/>
              {store.rewind.saved().map(d=><Button class={MENU_ITEM_CLASS} onPress={()=>store.rewind.reopen(d)}>
                <Icon name="squarePen" size={14} tone="muted"/>
                <Text class="text-xs text-foreground shrink truncate">{session.rewind.draftTitle+" · "+(d.text||session.rewind.mediaOnly)}</Text>
              </Button>)}
              {store.providerFork.draft()?<ProviderDraft store={store}/>:<ComposerCard store={store} />}
            </View>

            {pinnedSummary() ? (
              <View class="absolute top-3 bottom-3" style={{right:summaryRight(),width:SUMMARY_CARD_WIDTH_REM*16}}>
                <SummaryCard store={store} onClose={()=>store.setSummaryOpen("wide",false)}/>
              </View>
            ) : null}
          </View>
        </View>
      )}
      <BranchDialog store={store}/>
      <RewindDialog store={store}/>
      <ProviderConfirmation store={store}/>
    </View>
  );
}
