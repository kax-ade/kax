import { completeOnSpace, findMentionQuery } from "../../../../packages/client/src/components/transcript/mentionQuery";
import { SlashMenu, SuggestionStatus, suggestionNavigation } from "./SlashMenu";
import { batch, computed, effect, keymap, Overlay, Scroll, signal, Text, View, windowSize, type InputRef, type ViewRef } from "nsh";
import { findSlashQuery, matchSlashRows, replaceSlashRow } from "../../../../packages/client/src/components/transcript/slashQuery";
import { Button, Dialog, Tooltip } from "nsh/base";
import { Input } from "../../ui/Input";
import { buildInitPrompt, initTargetFile, parseSlashInput } from "../../../../packages/client/src/components/transcript/slashCommands";
import { visibleModelOptions } from "../../models";
import { contextRows } from "../../../../packages/client/src/components/modelIdentity";
import { modelOptionFor } from "../../../../packages/client/src/components/modelOptions";
import { OccupiedNotice } from "./OccupiedNotice";
import { CleanupThreatHint } from "./CleanupThreatHint";
import { ContextMeter, LongConversationHint } from "./ContextMeter";
import { ContextControls } from "./ContextControls";
import { QueueStrip } from "./QueueStrip";
import { McpStrip } from "../McpPanel";
import { SuspensionNotice } from "./SuspensionNotice";
import { MAX_ATTACHMENT_BYTES, pasteIntoComposer, pickAttachmentsForSend, readAttachments, readDroppedAttachments } from "../../attachments";
import { AttachmentChips } from "./AttachmentChips";
import { spawn } from "../../../../packages/client/src/i18n/catalogs/en/spawn";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { monoFamily } from "../../fonts";
import type { KaxStore } from "../../store";
import { ApprovalPicker } from "./ApprovalPicker";
import { Icon } from "../../ui/icons";
import { ModelEffortPicker, pickerCatalog } from "./ModelEffortPicker";
import { MessageCoins } from "./MessageCoins";
import { providerLabel } from "../../ui/ProviderIcon";
import {
  COMPOSER_CARD,
  COMPOSER_ICON_BTN,
  COMPOSER_SEND,
  TOOLTIP_CLASS,
} from "../../ui/tokens";

interface SlashCommandDef {
  command: string;
  description: string;
  run: (store: KaxStore) => void | boolean;
}

const SLASH_COMMANDS: SlashCommandDef[] = [
  { command: "/mcp", description: session.mcp.open, run: s=>s.openMcp() },
  { command: "/status", description: session.commands.label.status, run: s => s.contextControls.open() },
  { command: "/compact", description: session.commands.label.compact, run: s => s.contextControls.compact() },
  { command: "/diff", description: "Open Git diff in Reference Column", run: (s) => s.openDiffInReference(null) },
  { command: "/terminal", description: "Open live PTY terminal", run: (s) => void s.openTerminalInReference() },
  { command: "/new", description: "Start a new chat draft", run: (s) => s.openNewChatDraft() },
  { command: "/search", description: "Search all conversations", run: (s) => s.openWorkspacePage("search") },
  { command: "/projects", description: "Open Projects page", run: (s) => s.openWorkspacePage("projects") },
  { command: "/plugins", description: "Open Plugins & Native Extensions", run: (s) => s.openWorkspacePage("plugins") },
  { command: "/settings", description: "Open App Settings", run: (s) => s.openSettings("appearance") },
];

/**
 * Unified docked Composer Card matching `packages/client/src/components/composer-chrome.ts` 1:1:
 * - Single `COMPOSER_CARD` aligned to the 800px (`50rem`) reading column
 * - Floating `/` Slash Command & `@` mention popovers (never shift transcript height)
 * - Clean bottom toolbar (`COMPOSER_TOOLBAR`, no hard inner border): Paperclip, Provider/Model
 *   `<Menu>` pill, Permission `<Menu>` pill, and circular 28×28 `SendHorizontal` / Stop button.
 */
import { AssistanceActions, AssistanceCard } from "./PromptAssistance";
export function ComposerCard(props: { store: KaxStore }) {
  const narrow = signal(false);
  const { store } = props;
  let input:InputRef|undefined;
  effect(()=>{
    if (store.focusChat()) input?.focus();
  });
  const occupied = () => store.activeSession()?.state === "occupied" && !store.activeSession()?.parentSessionId &&
    (store.takeover.target() !== null || store.composerBlock() === session.sessionPanel.composerObserver);
  const menuDismissed = signal<boolean>(false);
  const attachments = store.composerFiles;
  const attachError = store.composerAttachError;

  const composerLocked=()=>store.sending() || !!store.composerBlock() || store.assistance.planLocked();
  const dragging=signal(false);
  const canDrop=()=>!composerLocked() && !occupied() && !store.activeSession()?.suspension;
  function pickAttachments(pasted?:(File|undefined)[]) {
    return store.readComposerAttachments(()=>pasted?readAttachments(pasted):pickAttachmentsForSend());
  }

  const caret=signal<number|null>(null);
  const selectedSlash=signal(0);
  const anchor=signal<ViewRef|null>(null);
  const available=signal(288);
  const popupHeight=()=>Math.min(available(),slashMatches().length?288:224,
    (slashMatches().length || people().length+mentionMatches().length)*32+10);
  function reveal(index:number) {
    const visible=Math.max(1,Math.floor((popupHeight()-10)/32));
    mentions.controls()?.scrollTo({y:Math.max(0,index-Math.floor(visible/2))*32});
  }
  const dismissedMention=signal<number|undefined>(undefined);
  const dismiss=()=>{
    const text=store.composerDraft();
    dismissedMention.set(findMentionQuery(text,caret()??text.length)?.start);
    menuDismissed.set(true);
  };
  const hideSuggestions=()=>menuDismissed() || store.assistance.planLocked();
  const mentions=suggestionNavigation();
  const slash=computed(()=>{
    const text=store.composerDraft();
    const pos=caret()??text.length;
    const run=hideSuggestions()?undefined:findSlashQuery(text,pos);
    if (!run) return null;
    const advertised=store.queue.commands();
    const commands=advertised.length?advertised:SLASH_COMMANDS.map(item=>({
      name:item.command.slice(1),source:"kax" as const,
    }));
    if (run.stage==="argument" && !commands.some(c=>c.name===run.command && c.source==="kax" && !("refusal" in c && c.refusal))) return null;
    const rows=matchSlashRows(run.query,commands,run,store.activeVendorModels());
    return {rows,run,text,pos};
  });
  const slashMatches=()=>slash()?.rows??[];
  function paneRefusal(name:string) {
    if (name==="review" && store.headerTree.reason()) return store.headerTree.reason()!;
    if (name==="diff" && !store.sessionView.canDiff() ||
        name==="review" && (!store.headerTree.actions().some(item=>item.action==="review") ||
          store.headerTree.busy()) ||
        name==="status" && !store.activeSession()?.origin ||
        name==="share" && (!store.settings().remoteFeaturesExperiment || !store.shared.selected() ||
          !store.shared.workspaces().some(w=>w.workspaceId===store.shared.selected())))
      return session.commands.refusedOnSend.replace("{{name}}",()=>name);
    return "";
  }
  const slashIndex=()=>Math.min(selectedSlash(),slashMatches().length-1);
  const chooseSlash=(index:number)=>{
    const current=slash();
    const row=current?.rows[index];
    if (!current || !row) return;
    const edit=replaceSlashRow(current.text,current.run,current.pos,row);
    selectedSlash.set(0);
    nav.reset();
    store.composerDraft.set(edit.text);
    caret.set(edit.caret);
    input?.focus();
    input?.setSelection(edit.caret);
  };
  const nav=suggestionNavigation();
  const mentionMatches = computed(() => {
    if (hideSuggestions()) return [];
    const val = store.composerDraft();
    const match = val.match(/@([^\s@]*)$/);
    if (!match) return [];
    const q = match[1].toLowerCase();
    return store
      .dirEntries()
      .filter((e) => !e.isDir && e.name.toLowerCase().includes(q))
      .slice(0, 8);
  });
  const people = computed(()=>hideSuggestions()?[]:store.personMatches(caret()??undefined));
  const selectedPerson = signal(0);
  effect(()=>{
    if (selectedPerson()>=people().length && selectedPerson()!==0) selectedPerson.set(0);
  });
  function pickPerson(index:number) {
    const person = people()[index];
    if (!person) return;
    const next=store.pickPerson(person.userId,caret()??undefined);
    if(next===undefined) return;
    selectedPerson.set(0);
    menuDismissed.set(true);
    input?.focus();
    caret.set(next);
    input?.setSelection(next);
  }

  function applyMention(fileName: string) {
    const val = store.composerDraft();
    store.composerDraft.set(val.replace(/@[^\s@]*$/, `@${fileName} `));
  }

  function submitText(raw?: string) {
    if (store.assistance.planLocked() || store.attachmentReads()) return;
    if (raw!==undefined && slashMatches().length) return chooseSlash(slashIndex());
    if (raw !== undefined && people().length) return pickPerson(selectedPerson());
    const base = (raw ?? store.composerDraft()).trim();
    const files = attachments();
    if (!base && files.length === 0) return;
    if (store.assistance.intercept()) return;
    if (base.startsWith("/") && files.length === 0) {
      const name=base.slice(1).split(/\s/u)[0];
      const advertised=store.queue.commands().find(c=>c.name===name);
      if (advertised?.refusal) {
        store.workspaceNotice.set(session.commands.refusedOnSend.replace("{{name}}",()=>name));
        return;
      }
      const intent = parseSlashInput(base,store.queue.commands());
      if (intent?.kind==="surface") {
        const reason=paneRefusal(intent.surface);
        if (reason) {
          store.workspaceNotice.set(reason);
          return;
        }
        const key=store.composerDraft.key();
        if (intent.surface==="diff") store.sessionView.open("diff");
        else if (intent.surface==="review") {
          const action=store.headerTree.actions().find(item=>item.action==="review");
          if (!action || !action.run()) return;
        } else if (intent.surface==="share") store.openWorkspacePage("workspaceSettings",false,"machines");
        else if (intent.surface==="mcp") store.openMcp();
        else if (intent.surface!=="status" || !store.contextControls.open()) {
          store.workspaceNotice.set(session.commands.refusedOnSend.replace("{{name}}",()=>name));
          return;
        }
        store.composerDraft.update(()=>"",key);
        return;
      }
      if (intent?.kind==="init" || intent?.kind==="newChat" || intent?.kind==="longContext") {
        const chat=store.activeSession();
        const vendor=chat?.vendor;
        if (!chat?.origin || (vendor!=="claude" && vendor!=="codex" && vendor!=="gemini")) {
          store.workspaceNotice.set(session.commands.unavailable);
          return;
        }
        if (intent.kind==="init") {
          void store.sendMessage(buildInitPrompt(vendor,intent.guidance,{
            base:session.commands.initPrompt.replaceAll("{{file}}",initTargetFile(vendor)),
            focusLabel:session.commands.initPromptFocus,
          }));
          return;
        }
        if (intent.kind==="newChat") {
          if (!chat.cwd) {
            store.workspaceNotice.set(session.commands.unavailable);
            return;
          }
          const key=store.composerDraft.key();
          batch(()=>{
            store.openNewChatDraft(chat.cwd,chat.machineId,undefined,chat.origin);
            if (!store.draftHasProvider() || store.spawnVendor()!==vendor) {
              store.spawnVendor.set(vendor);
              store.draftModel.set("default");
            }
            store.composerDraft.update(()=>"",key);
          });
          return;
        }
        const current=chat.pendingModel??chat.model;
        const rows=visibleModelOptions(store.activeVendorModels(),vendor,store.settings(),chat.machineId,current,false,
          store.endpointFor(chat.origin,chat.machineId,vendor).served);
        const row=current===undefined?rows[0]:rows.find(r=>r.id===current || r.longContextId===current);
        if (!row?.longContextId) {
          store.workspaceNotice.set(session.commands.longContextUnavailable);
          return;
        }
        const target=intent.enabled?row.longContextId:row.id;
        if (target===current || store.setSessionModel(target)) store.composerDraft.set("");
        return;
      }
      if ((intent?.kind === "needsInterval" || intent?.kind === "needsArgument") && intent.name==="loop") {
        store.workspaceNotice.set(session.commands[intent.kind].replaceAll("{{name}}","loop"));
        return;
      }
      if (intent?.kind === "loop" || intent?.kind === "loopStatus") {
        const sent = intent.kind==="loopStatus" ? store.changeLoop(intent.status)
          : intent.schedule.mode==="interval" && store.scheduleLoop(intent.prompt,intent.schedule.everySeconds);
        if (sent) store.composerDraft.set("");
        return;
      }
      if (intent?.kind === "refused") {
        store.workspaceNotice.set(session.commands.refusedOnSend.replace("{{name}}",()=>intent.name));
        return;
      }
      if (intent?.kind === "model" || intent?.kind === "openModelPicker") {
        if (intent.kind === "model" && !store.setSessionModel(intent.id)) return;
        if (intent.kind === "openModelPicker" && !store.openModelPicker()) return;
        store.composerDraft.set("");
        return;
      }
      const exact = (!store.queue.commands().length || advertised?.source==="kax" || intent?.kind==="compact") &&
        SLASH_COMMANDS.find((c) => c.command === base.toLowerCase());
      if (exact) {
        applyCommand(exact);
        return;
      }
      if (intent) {
        const message=intent.kind==="needsArgument"?session.commands.needsArgument:
          intent.kind==="tooLong"?session.commands.tooLong.replace("{{limit}}",String(intent.limit)):session.commands.unsupported;
        store.workspaceNotice.set(message.replaceAll("{{name}}",()=>name));
        return;
      }
    }
    if (!store.activeSession() || store.sending()) return;
    void store.sendMessage(base);
  }

  function applyCommand(item: SlashCommandDef) {
    const key = store.composerDraft.key();
    if (item.run(store) !== false) store.composerDraft.update(() => "", key);
  }

  const isRunning = () => store.activeTranscriptDisplay().activity.kind === "running";
  const inputFocused = signal(false);
  // Arrows, Tab, Space, Escape and Enter belong to the IME candidate window.
  const composing = signal(false);
  effect(()=>{
    if (composerLocked() || store.activeSession()?.suspension) composing.set(false);
  });
  effect(() => {
    if (!inputFocused() || composing() || store.draftMode() || store.branch.intent() || store.settingsOpen() ||
        store.pluginsOpen() || store.commandPaletteOpen() || store.activeWorkspacePage() || store.workspaceDialog()) return;
    const menu = slashMatches().length || people().length || mentionMatches().length;
    if (!menu && (!isRunning() || store.decisionBlock())) return;
    return keymap.bind("escape", () => {
      if (slashMatches().length || people().length || mentionMatches().length) dismiss();
      else if (isRunning() && !store.decisionBlock()) store.interruptActiveSession();
    }, {when:"always",forFocus:true});
  });
  effect(()=>{
    if (!inputFocused() || composing() || !slashMatches().length) return;
    const step=(delta:number)=>{
      const n=slashMatches().length;
      const next=(slashIndex()+delta+n)%n;
      selectedSlash.set(next);
      nav.reveal(next);
    };
    const up=keymap.bind("up",()=>step(-1),{when:"always",forFocus:true});
    const down=keymap.bind("down",()=>step(1),{when:"always",forFocus:true});
    const tab=keymap.bind("tab",()=>chooseSlash(slashIndex()),{when:"always",forFocus:true});
    return ()=>{up();down();tab();};
  });
  effect(()=>{
    if (!inputFocused() || composing() || slashMatches().length || !people().length) return;
    const step = (delta:number)=>{
      selectedPerson.update(n=>(n+delta+people().length)%people().length);
      reveal(selectedPerson());
    };
    const up = keymap.bind("up",()=>step(-1),{when:"always",forFocus:true});
    const down = keymap.bind("down",()=>step(1),{when:"always",forFocus:true});
    const tab=keymap.bind("tab",()=>pickPerson(selectedPerson()),{when:"always",forFocus:true});
    // Bind the physical space only for an unambiguous match. Inserting text via
    // paste or a completed row must never turn a plain name into a recipient.
    const text=store.composerDraft();
    const query=findMentionQuery(text,caret()??text.length);
    const matches=people();
    const exact=query && query.start!==dismissedMention() && completeOnSpace(query.query+" ",matches);
    const space=exact?keymap.bind("space",()=>pickPerson(matches.indexOf(exact)),{when:"always",forFocus:true}):undefined;
    return ()=>{up();down();tab();space?.();};
  });
  const canSend = () =>
    !store.attachmentReads() && !store.composerBlock() && !store.coins.busy() && !store.assistance.planLocked() &&
    (store.composerDraft().trim().length > 0 || attachments().length > 0) &&
    !store.sending();

  const vendorLabel = () => store.activeSession()?.vendor || "claude";
  const mirrored = () => store.activeSession()?.state==="occupied";
  const selectedModel = store.selectedModel;
  const modelRows = computed(()=>contextRows(store.activeVendorModels()));
  const modelLabel = () => {
    const model = selectedModel();
    if (!model) return pickerCatalog(store).session.transcript.modelPlaceholder;
    const row=modelOptionFor(modelRows(),model) ?? contextRows([{id:model,label:model}])[0];
    if (row?.longContextId===model) return pickerCatalog(store).session.transcript.longContextPill.replace("{{model}}",()=>row.label);
    if (model==="default" && (!row?.label || row.label==="Default" || row.label==="default")) return pickerCatalog(store).spawn.effort.levels.default;
    return row?.label || model;
  };

  return (
    <View class="relative px-4 pb-2 pt-1.5 bg-background items-center">
      <View class="relative w-full max-w-[800px]">
        <CleanupThreatHint store={store}/>
        {store.activeTranscriptDisplay().usage ? <LongConversationHint store={store}/> : null}
        {store.queue.entries().length ? <QueueStrip store={store}/> : null}
        {store.sendFailure() ? (
          <View testID="send-failure" class="my-2 rounded-md bg-destructive/10 px-3 py-2 gap-1">
            <View class="flex-row items-start gap-2">
              <Text class="text-destructive text-sm flex-1">
                {store.sendFailure()?.reason
                  ? spawn.sendFailureNotice.withReason.replace("{{what}}", spawn.sendFailure.message)
                    .replace("{{reason}}", () => store.sendFailure()?.reason ?? "")
                  : spawn.sendFailure.message}
              </Text>
              {!store.composerBlock() && store.sendFailure()?.text && !("plugin" in store.sendFailure()!) ? (
                <Button testID="resend-message" class="px-2 py-1 border border-border rounded-md hover:bg-accent"
                  onPress={() => store.resendFailed()}>
                  <Text class="text-foreground text-xs">{spawn.sendFailureNotice.resend}</Text>
                </Button>
              ) : null}
              <Button testID="dismiss-failure" class="px-2 py-1 rounded-md hover:bg-accent"
                onPress={() => store.dismissFailure()}>
                <Text class="text-foreground text-xs">{spawn.sendFailureNotice.dismiss}</Text>
              </Button>
            </View>
            <Scroll class="max-h-[108px] bg-muted rounded-md">
              <View selectable class="px-2 py-1">
                <Text class="text-xs text-foreground">{store.sendFailure()?.text}</Text>
              </View>
            </Scroll>
          </View>
        ) : null}
        <SuggestionStatus count={slashMatches().length} labels={pickerCatalog(store).session.commands}/>
        <SuggestionStatus count={slashMatches().length?0:people().length} labels={pickerCatalog(store).session.mentions}/>
        {slashMatches().length || people().length || mentionMatches().length ?
          <Overlay anchor={anchor()} align="start" placement="top" margin={8} offset={4}
            onPosition={e=>available.set(Math.max(0,e.available.height))} onPressOutside={dismiss} onCancel={composing()?undefined:dismiss}
            style={{width:Math.min(slashMatches().length?320:256,Math.max(1,windowSize().width-16))}}>
          {slashMatches().length > 0 ? (
          <SlashMenu rows={slashMatches()} labels={pickerCatalog(store).session.commands} vendor={providerLabel(vendorLabel())}
            navigation={nav} available={available()} selected={slashIndex()} highlight={i=>selectedSlash.set(i)}
            choose={chooseSlash} refusal={paneRefusal} fallback={name=>SLASH_COMMANDS.find(item=>item.command==="/"+name)?.description}/>
        ) : (
          <Scroll ref={mentions.list} role="listbox" accessibilityLabel={pickerCatalog(store).session.mentions.pickerAria}
            testID="inline-mention-menu"
            style={{height:popupHeight()}}
            class="rounded-lg bg-popover border border-border shadow-lg" contentClass="p-1"
          >
            {people().map((person,index)=>
              <Button role="option" focusable={false} accessibilityState={{selected:selectedPerson()===index}}
                ref={mentions.option(index)} testID={"mention-person-"+person.userId} onMouseEnter={()=>selectedPerson.set(index)} onPress={()=>pickPerson(index)}
                class={"px-2.5 h-8 rounded-sm hover:bg-accent flex-row items-center gap-2 "+(selectedPerson()===index?"bg-accent":"")}>
                <Text class="text-popover-foreground text-sm truncate flex-1">{person.name}</Text>
                <Text class={"shrink-0 text-[11px] "+(person.self||person.online?"text-ok":"text-muted-foreground")}>{person.self?pickerCatalog(store).session.mentions.pickerYou:
                  person.online?pickerCatalog(store).session.mentions.pickerOnline:pickerCatalog(store).session.mentions.pickerOffline}</Text>
              </Button>)}
            {mentionMatches().map((entry) => (
              <Button
                role="option" focusable={false} class="px-2.5 h-8 rounded-sm hover:bg-accent flex-row items-center gap-2"
                onPress={() => {applyMention(entry.name);input?.focus();input?.setSelection(store.composerDraft().length);}}
              >
                <Icon name="fileCode" size={12} tone="muted" />
                <Text
                  style={{ fontFamily: monoFamily() }}
                  class="text-popover-foreground text-xs truncate flex-1"
                >
                  {entry.name}
                </Text>
              </Button>
            ))}
          </Scroll>
        )}
        </Overlay> : null}
        {store.draftMentions().length ? <Text class="text-muted-foreground text-xs py-1">{pickerCatalog(store).session.mentions.composerNotice}</Text>:null}

        {/* Unified COMPOSER_CARD (`composer-chrome.ts`) */}
        <View class={COMPOSER_CARD+(dragging() && canDrop()?" ring-2 ring-inset ring-primary-ink":"")} style={store.palette.pop()}
          onFileDragEnter={e=>dragging.set(canDrop() && e.uris.length>0)}
          onFileDragLeave={()=>dragging.set(false)}
          onFileDrop={canDrop()?e=>{
            dragging.set(false);
            if(canDrop() && e.uris.length) void store.readComposerAttachments(()=>readDroppedAttachments(e));
          }:undefined}>
          <View ref={node=>anchor.set(node)} style={{pointerEvents:"none"}} class="absolute left-2 right-2 top-0 bottom-0"/>
          {occupied() ? <>
            <OccupiedNotice store={store} />
            <View class="px-2 pb-2 flex-row items-center flex-wrap gap-1">
              <ApprovalPicker store={store}/>
              <View class="flex-1"/>
              {store.activeTranscriptDisplay().usage ? <ContextMeter store={store} narrow={()=>true}/> : null}
              <ModelEffortPicker store={store} label={modelLabel()} rows={store.activeVendorModels()}/>
            </View>
          </> : <>
          {store.coins.key()?<MessageCoins store={store}/>:null}
          <AttachmentChips locale={store.settings().locale} files={attachments} disabled={()=>store.sending() || store.assistance.planLocked()}/>
          <AssistanceCard store={store} send={text=>void store.sendMessage(text)}/>
          {store.activeSession()?.suspension ? <SuspensionNotice store={store}/> : <View class="px-3 pt-3 pb-1">
            <Input
              ref={node=>{input=node;}}
              pasteBehavior="report" pasteMaxSize={MAX_ATTACHMENT_BYTES}
              onPaste={e=>{if(!composerLocked()) pasteIntoComposer(e,input,pickAttachments);}}
              accessibilityControls={slashMatches().length?nav.controls():people().length || mentionMatches().length?mentions.controls():null}
              accessibilityActiveDescendant={slashMatches().length?nav.active(slashIndex()):people().length?mentions.active(selectedPerson()):null}
              testID="composer-input" readonly={store.assistance.planLocked()} disabled={store.sending() || !!store.composerBlock()}
              onFocus={()=>inputFocused.set(true)} onBlur={()=>{inputFocused.set(false);composing.set(false);}}
              onCompositionChange={e=>composing.set(e.composing)}
              class="w-full bg-transparent text-foreground text-sm"
              style={{ minHeight: 46, maxHeight: 160 }}
              multiline
              submitBehavior="submit"
              placeholder={
                store.activeSession()
                  ? pickerCatalog(store).session.transcript.placeholder
                  : "Select or start a chat to send messages..."
              }
              value={store.composerDraft()}
              onSelectionChange={e=>caret.set(e.start)}
              onChange={(e) => {
                selectedSlash.set(0);
                nav.reset();
                mentions.reset();
                if(!e.value) dismissedMention.set(undefined);
                menuDismissed.set(false);
                selectedPerson.set(0);
                store.composerDraft.set(e.value);
              }}
              onSubmit={e=>{if(!composing()) submitText(e.text);}}
            />
          </View>}

          {/* Single Toolbar Row (`COMPOSER_TOOLBAR`: px-2 pb-2, no divider line) */}
          <View class="px-2 pb-2 flex-row items-center justify-between gap-1"
            onLayout={e=>narrow.set(e.bounds.size.width < 490)}>
            <View class="flex-row items-center gap-1 flex-1">
              <Button
                testID="composer-attach-btn" disabled={composerLocked()}
                accessibilityLabel={pickerCatalog(store).session.transcript.attachAria}
                tooltip={
                  <Tooltip placement="top" offset={6} class={TOOLTIP_CLASS}>
                    <Text class="text-popover-foreground text-xs">{pickerCatalog(store).session.transcript.attachAria}</Text>
                  </Tooltip>
                }
                class={COMPOSER_ICON_BTN}
                onPress={() => void pickAttachments()}
              >
                <Icon name="paperclip" size={14} tone="muted" />
              </Button>
              <AssistanceActions store={store}/>
              {store.mcp.rows().length ? <McpStrip store={store}/> : null}

              {store.activeSession() ? (
                <>
                  <ApprovalPicker store={store}/>
                  <View class="flex-1" />
                  {/* Model picker pill (`ComposerModelPicker`) */}
                  <ModelEffortPicker store={store} label={modelLabel()} working={isRunning()} rows={store.activeVendorModels()}/>
                </>
              ) : null}
            </View>

            {/* Right end: Circular Stop (when active & both input and attachments are empty) or SendHorizontal */}
            {store.activeTranscriptDisplay().usage ? <ContextMeter store={store} narrow={narrow}/> : null}
            {store.activeSession() ? <ContextControls store={store}/> : null}
            {isRunning() && !store.composerDraft().trim() && attachments().length === 0 ? (
              <Button
                testID="composer-stop-btn" disabled={!!store.composerBlock()}
                accessibilityLabel={pickerCatalog(store).session.agent.stopAria.replace("{{hint}}",pickerCatalog(store).session.agent.stopHint)}
                class="w-7 h-7 rounded-full bg-destructive/20 hover:bg-destructive/30 items-center justify-center"
                onPress={() => store.interruptActiveSession()}
              >
                <Icon name="stop" size={12} tone="destructive" />
              </Button>
            ) : (
              <Button
                testID="send-btn"
                accessibilityLabel={pickerCatalog(store).session.transcript.sendAria}
                class={COMPOSER_SEND}
                disabled={!canSend()}
                onPress={() => submitText()}
              >
                <Icon name="sendHorizontal" size={14} tone="primaryFg" />
              </Button>
            )}
          </View>
          </>}
        </View>

        {store.composerBlock() && !occupied() && !store.resumeKey() ? (
          <Text testID="composer-read-only" class="text-muted-foreground text-xs pt-1">{store.composerBlock()}</Text>
        ) : null}
        {!mirrored() && store.activeSession()?.pendingModel && store.activeSession()?.pendingModel !== store.activeSession()?.model ?
          <View focusable tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">
            {pickerCatalog(store).session.transcript.modelNextTurnWhy.replace("{{model}}",modelLabel)}
          </Text></Tooltip>}>
            <Text class="text-muted-foreground text-xs">{pickerCatalog(store).session.transcript.modelNextTurn}</Text>
          </View> : null}
        {store.modelRebind() ? <Dialog open accessibilityLabel={pickerCatalog(store).session.modelRebind.title}
          onOpenChange={e=>{if(!e.open) store.modelRebind.set(null);}} backdropClass="bg-black/50"
          class="m-auto w-[448px] max-w-[94%] bg-background rounded-xl border border-border p-6 gap-4">
          <Text class="text-lg font-semibold text-foreground">{pickerCatalog(store).session.modelRebind.title}</Text>
          <Text class="text-sm text-muted-foreground">{pickerCatalog(store).session.modelRebind.description
            .replace("{{vendor}}",()=>providerLabel(vendorLabel())).replace("{{model}}",()=>store.modelRebind()?.label ?? "")}</Text>
          <View class="flex-row flex-wrap justify-end gap-2">
            <Button testID="model-rebind-cancel" class="rounded-md bg-muted px-3 h-8 justify-center hover:bg-accent"
              onPress={()=>store.modelRebind.set(null)}><Text class="text-xs text-foreground">{pickerCatalog(store).session.modelRebind.cancel}</Text></Button>
            <Button testID="model-rebind-confirm" class="rounded-md bg-primary px-3 h-8 justify-center"
              onPress={()=>store.confirmModelRebind()}><Text class="text-xs text-primary-foreground">{pickerCatalog(store).session.modelRebind.confirm}</Text></Button>
          </View>
        </Dialog> : null}
        {attachError() ? (
          <Text testID="composer-attach-error" class="text-destructive text-xs pt-1 px-1">
            {attachError()}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
