import { computed, effect, keymap, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Input, Menu, MenuItem, Tooltip } from "nsh/base";
import { parseSlashInput } from "../../../../packages/client/src/components/transcript/slashCommands";
import { OccupiedNotice } from "./OccupiedNotice";
import { CleanupThreatHint } from "./CleanupThreatHint";
import { ContextMeter, LongConversationHint } from "./ContextMeter";
import { ContextControls } from "./ContextControls";
import { QueueStrip } from "./QueueStrip";
import { McpStrip } from "../McpPanel";
import { SuspensionNotice } from "./SuspensionNotice";
import { pickAttachmentsForSend } from "../../attachments";
import { spawn } from "../../../../packages/client/src/i18n/catalogs/en/spawn";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { FONT_MONO } from "../../fonts";
import type { KaxStore } from "../../store";
import type { PermissionModeName } from "../../types";
import { Icon, MenuCheck } from "../../ui/icons";
import { ProviderIcon, providerLabel } from "../../ui/ProviderIcon";
import {
  COMPOSER_CARD,
  COMPOSER_ICON_BTN,
  COMPOSER_PILL,
  COMPOSER_SEND,
  MENU_ITEM_CLASS,
  MENU_POPUP_CLASS,
  TOOLTIP_CLASS,
} from "../../ui/tokens";

function permissionLabel(mode?: string) {
  if (mode === "auto" || mode === "plan" || mode === "bypass") return session.permissions[mode];
  return mode && mode !== "ask" ? mode : session.permissions.ask;
}

const PERMISSION_MODES: PermissionModeName[] = ["ask", "auto", "plan", "bypass"];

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
export function ComposerCard(props: { store: KaxStore }) {
  const narrow = signal(false);
  const { store } = props;
  let input:{focus():void}|undefined;
  effect(()=>{
    if (store.focusChat()) input?.focus();
  });
  const occupied = () => store.activeSession()?.state === "occupied" && !store.activeSession()?.parentSessionId &&
    (store.takeover.target() !== null || store.composerBlock() === session.sessionPanel.composerObserver);
  const menuDismissed = signal<boolean>(false);
  const attachments = store.composerFiles;
  const attachError = store.composerAttachError;

  async function pickAttachments() {
    attachError.set(null);
    const target = attachments.key();
    try {
      const { files: staged, error } = await pickAttachmentsForSend();
      if (staged.length > 0) {
        attachments.update((prev) => [...prev, ...staged], target);
      }
      if (error) {
        attachError.update(() => error, target);
      }
    } catch (err) {
      // Never mutate user draft text on picker cancellation or failure
      attachError.update(() => err instanceof Error ? err.message : "Could not attach files", target);
    }
  }

  const slashMatches = computed<SlashCommandDef[]>(() => {
    if (menuDismissed()) return [];
    const val = store.composerDraft().trim();
    if (!val.startsWith("/")) return [];
    const q = val.toLowerCase();
    const model = store.queue.commands().find(c=>c.source==="kax" && c.name==="model");
    const commands = model && !model.refusal ? [...SLASH_COMMANDS,{
      command:"/model",description:session.commands.label.model,run:(s:KaxStore)=>s.openModelPicker(),
    }] : SLASH_COMMANDS;
    const matches = commands.filter((c) => c.command.startsWith(q));
    const loop = store.queue.commands().find(c=>c.name==="loop");
    if (loop?.source==="kax" && !loop.refusal && "/loop".startsWith(q) && !/\s/u.test(store.composerDraft())) {
      matches.push({command:"/loop",description:session.commands.label.loop,run:s=>{
        s.composerDraft.set("/loop ");
        return false;
      }});
    }
    return matches;
  });

  const mentionMatches = computed(() => {
    if (menuDismissed()) return [];
    const val = store.composerDraft();
    const match = val.match(/@([^\s@]*)$/);
    if (!match) return [];
    const q = match[1].toLowerCase();
    return store
      .dirEntries()
      .filter((e) => !e.isDir && e.name.toLowerCase().includes(q))
      .slice(0, 8);
  });
  const people = computed(()=>menuDismissed()?[]:store.personMatches().slice(0,8));
  const selectedPerson = signal(0);
  effect(()=>{
    if (selectedPerson()>=people().length && selectedPerson()!==0) selectedPerson.set(0);
  });
  function pickPerson(index:number) {
    const person = people()[index];
    if (!person) return;
    store.pickPerson(person.userId);
    selectedPerson.set(0);
    menuDismissed.set(true);
  }

  function applyMention(fileName: string) {
    const val = store.composerDraft();
    store.composerDraft.set(val.replace(/@[^\s@]*$/, `@${fileName} `));
  }

  function submitText(raw?: string) {
    if (raw !== undefined && people().length) return pickPerson(selectedPerson());
    const base = (raw ?? store.composerDraft()).trim();
    const files = attachments();
    if (!base && files.length === 0) return;
    if (base.startsWith("/") && files.length === 0) {
      const intent = parseSlashInput(base,store.queue.commands());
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
      const exact = SLASH_COMMANDS.find((c) => c.command === base.toLowerCase());
      if (exact) {
        applyCommand(exact);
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
  effect(() => {
    if (!inputFocused() || store.draftMode() || store.branch.intent() || store.settingsOpen() ||
        store.pluginsOpen() || store.commandPaletteOpen() || store.activeWorkspacePage()) return;
    const menu = slashMatches().length || people().length || mentionMatches().length;
    if (!menu && (!isRunning() || store.decisionBlock())) return;
    return keymap.bind("escape", () => {
      if (slashMatches().length || people().length || mentionMatches().length) menuDismissed.set(true);
      else if (isRunning() && !store.decisionBlock()) store.interruptActiveSession();
    }, {when:"always",forFocus:true});
  });
  effect(()=>{
    if (!inputFocused() || !people().length) return;
    const step = (delta:number)=>selectedPerson.update(n=>(n+delta+people().length)%people().length);
    const up = keymap.bind("up",()=>step(-1),{when:"always",forFocus:true});
    const down = keymap.bind("down",()=>step(1),{when:"always",forFocus:true});
    return ()=>{up();down();};
  });
  const canSend = () =>
    !store.composerBlock() &&
    (store.composerDraft().trim().length > 0 || attachments().length > 0) &&
    !store.sending();

  const vendorLabel = () => store.activeSession()?.vendor || "claude";
  const selectedModel = () => store.activeSession()?.pendingModel || store.activeSession()?.model || "default";
  const modelLabel = () => {
    const model = selectedModel();
    return store.activeVendorModels().find(m => m.id === model)?.label || (model === "default" ? "Default" : model);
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
              {!store.composerBlock() && store.sendFailure()?.text ? (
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
        {/* Floating Slash Command Menu (`SlashCommandMenu.tsx` parity, does not shift layout) */}
        {slashMatches().length > 0 ? (
          <View
            testID="slash-command-menu"
            class="absolute bottom-full left-0 right-0 mb-1.5 z-20 p-1 rounded-lg bg-popover border border-border shadow-lg gap-0.5"
          >
            {slashMatches().map((item) => (
              <Button
                testID={`slash-cmd-${item.command.slice(1)}`}
                class="px-2.5 py-1.5 rounded-sm hover:bg-accent flex-row items-center justify-between gap-2"
                onPress={() => applyCommand(item)}
              >
                <Text
                  style={{ fontFamily: FONT_MONO }}
                  class="text-popover-foreground text-xs font-semibold"
                >
                  {item.command}
                </Text>
                <Text class="text-muted-foreground text-xs flex-1 truncate">
                  {item.description}
                </Text>
              </Button>
            ))}
          </View>
        ) : null}

        {store.draftMentions().length ? <Text class="text-muted-foreground text-xs py-1">{session.mentions.composerNotice}</Text>:null}
        {people().length || mentionMatches().length ? (
          <View
            testID="inline-mention-menu"
            class="absolute bottom-full left-0 right-0 mb-1.5 z-20 p-1 rounded-lg bg-popover border border-border shadow-lg gap-0.5"
          >
            {people().map((person,index)=>
              <Button testID={"mention-person-"+person.userId} onPress={()=>pickPerson(index)}
                class={"px-2.5 py-1.5 rounded-sm hover:bg-accent flex-row items-center gap-2 "+(selectedPerson()===index?"bg-accent":"")}>
                <Icon name="user" size={12}/>
                <Text class="text-popover-foreground text-xs truncate flex-1">{person.name}</Text>
                <Text class="text-muted-foreground text-[11px]">{person.self?session.mentions.pickerYou:
                  person.online?session.mentions.pickerOnline:session.mentions.pickerOffline}</Text>
              </Button>)}
            {mentionMatches().slice(0,8-people().length).map((entry) => (
              <Button
                class="px-2.5 py-1.5 rounded-sm hover:bg-accent flex-row items-center gap-2"
                onPress={() => applyMention(entry.name)}
              >
                <Icon name="fileCode" size={12} tone="muted" />
                <Text
                  style={{ fontFamily: FONT_MONO }}
                  class="text-popover-foreground text-xs truncate flex-1"
                >
                  {entry.name}
                </Text>
              </Button>
            ))}
          </View>
        ) : null}

        {/* Unified COMPOSER_CARD (`composer-chrome.ts`) */}
        <View class={COMPOSER_CARD}>
          {occupied() ? <OccupiedNotice store={store} /> : <>
          {attachments().length > 0 ? (
            <View class="px-3 pt-2.5 flex-row flex-wrap gap-1.5">
              {attachments().map((att) => (
                <View class="px-2 py-0.5 rounded-md bg-accent flex-row items-center gap-1.5">
                  <Icon name="fileCode" size={12} tone="muted" />
                  <Text class="text-foreground text-xs max-w-[180px] truncate">{att.name}</Text>
                  <Button
                    accessibilityLabel={`Remove ${att.name}`}
                    class="w-4 h-4 rounded items-center justify-center hover:bg-row-selected"
                    onPress={() =>
                      attachments.update((prev) => prev.filter((item) => item.id !== att.id))
                    }
                  >
                    <Icon name="x" size={10} tone="muted" />
                  </Button>
                </View>
              ))}
            </View>
          ) : null}
          {store.activeSession()?.suspension ? <SuspensionNotice store={store}/> : <View class="px-3 pt-3 pb-1">
            <Input
              ref={node=>{input=node;}}
              testID="composer-input" disabled={store.sending() || !!store.composerBlock()}
              onFocus={()=>inputFocused.set(true)} onBlur={()=>inputFocused.set(false)}
              class="w-full bg-transparent text-foreground text-sm"
              style={{ minHeight: 46, maxHeight: 160 }}
              multiline
              submitBehavior="submit"
              placeholder={
                store.activeSession()
                  ? "Type a message..."
                  : "Select or start a chat to send messages..."
              }
              value={store.composerDraft()}
              onChange={(e) => {
                menuDismissed.set(false);
                selectedPerson.set(0);
                store.composerDraft.set(e.value);
              }}
              onSubmit={(e) => submitText(e.text)}
            />
          </View>}

          {/* Single Toolbar Row (`COMPOSER_TOOLBAR`: px-2 pb-2, no divider line) */}
          <View class="px-2 pb-2 flex-row items-center justify-between gap-1"
            onLayout={e=>narrow.set(e.bounds.size.width < 490)}>
            <View class="flex-row items-center gap-1 flex-1">
              <Button
                testID="composer-attach-btn" disabled={store.sending() || !!store.composerBlock()}
                accessibilityLabel="Attach files"
                tooltip={
                  <Tooltip placement="top" offset={6} class={TOOLTIP_CLASS}>
                    <Text class="text-popover-foreground text-xs">Attach files</Text>
                  </Tooltip>
                }
                class={COMPOSER_ICON_BTN}
                onPress={() => void pickAttachments()}
              >
                <Icon name="paperclip" size={14} tone="muted" />
              </Button>
              {store.mcp.rows().length ? <McpStrip store={store}/> : null}

              {store.activeSession() ? (
                <>
                  {/* Permission mode picker pill */}
                  <Menu
                    placement="top"
                    align="start"
                    offset={4}
                    popupClass={`w-40 ${MENU_POPUP_CLASS}`}
                    trigger={
                      <Button testID="composer-permission-btn" disabled={!!store.composerBlock()} class={COMPOSER_PILL}>
                        <Icon name="shield" size={13} tone="muted" />
                        <Text class="text-foreground text-xs">
                          {permissionLabel(store.activeSession()?.permissionMode)}
                        </Text>
                        <Icon name="chevronUp" size={12} tone="muted" />
                      </Button>
                    }
                  >
                    {PERMISSION_MODES.map((mode) => {
                      const active = (store.activeSession()?.permissionMode || "ask") === mode;
                      return (
                        <MenuItem
                          class={MENU_ITEM_CLASS}
                          onSelect={() => store.setSessionPermissionMode(mode)}
                        >
                          <MenuCheck selected={active} />
                          <Text class="text-popover-foreground text-xs">{session.permissions[mode]}</Text>
                        </MenuItem>
                      );
                    })}
                  </Menu>
                  <View class="flex-1" />
                  {/* Model picker pill (`ComposerModelPicker`) */}
                  <Menu
                    open={store.modelPickerOpen()}
                    onOpenChange={e=>{if (e.open) store.openModelPicker(); else store.modelPickerOpen.set(false);}}
                    placement="top"
                    align="end"
                    offset={4}
                    popupClass={`w-56 ${MENU_POPUP_CLASS}`}
                    trigger={
                      <Button testID="composer-model-btn" disabled={store.modelPickerDisabled()} class={`${COMPOSER_PILL} shrink min-w-0`}>
                        <ProviderIcon vendor={vendorLabel()} working={isRunning()} />
                        <Text class="text-foreground text-xs shrink truncate max-w-[140px]">
                          {modelLabel()}
                        </Text>
                        <Icon name="chevronUp" size={12} tone="muted" />
                      </Button>
                    }
                  >
                    {(store.activeVendorModels().length > 0
                      ? store.activeVendorModels()
                      : [{ id: "default", vendor: vendorLabel(), label: "Default" }]
                    ).map((m) => {
                      const active = selectedModel() === m.id;
                      return (
                        <MenuItem
                          testID={"composer-model-"+m.id}
                          class={MENU_ITEM_CLASS}
                          onSelect={() => store.setSessionModel(m.id)}
                        >
                          <MenuCheck selected={active} />
                          <Text class="text-popover-foreground text-xs flex-1 truncate">
                            {m.label || m.id}
                          </Text>
                        </MenuItem>
                      );
                    })}
                  </Menu>
                </>
              ) : null}
            </View>

            {/* Right end: Circular Stop (when active & both input and attachments are empty) or SendHorizontal */}
            {store.activeTranscriptDisplay().usage ? <ContextMeter store={store} narrow={narrow}/> : null}
            {store.activeSession() ? <ContextControls store={store}/> : null}
            {isRunning() && !store.composerDraft().trim() && attachments().length === 0 ? (
              <Button
                testID="composer-stop-btn" disabled={!!store.composerBlock()}
                accessibilityLabel="Stop agent"
                class="w-7 h-7 rounded-full bg-destructive/20 hover:bg-destructive/30 items-center justify-center"
                onPress={() => store.interruptActiveSession()}
              >
                <Icon name="stop" size={12} tone="destructive" />
              </Button>
            ) : (
              <Button
                testID="send-btn"
                accessibilityLabel="Send message"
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
        {store.activeSession()?.pendingModel && store.activeSession()?.pendingModel !== store.activeSession()?.model ?
          <View focusable tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">
            {session.transcript.modelNextTurnWhy.replace("{{model}}",modelLabel)}
          </Text></Tooltip>}>
            <Text class="text-muted-foreground text-xs">{session.transcript.modelNextTurn}</Text>
          </View> : null}
        {store.modelRebind() ? <Dialog open accessibilityLabel={session.modelRebind.title}
          onOpenChange={e=>{if(!e.open) store.modelRebind.set(null);}} backdropClass="bg-black/50"
          class="m-auto w-[448px] max-w-[94%] bg-background rounded-xl border border-border p-6 gap-4">
          <Text class="text-lg font-semibold text-foreground">{session.modelRebind.title}</Text>
          <Text class="text-sm text-muted-foreground">{session.modelRebind.description
            .replace("{{vendor}}",()=>providerLabel(vendorLabel())).replace("{{model}}",()=>store.modelRebind()?.label ?? "")}</Text>
          <View class="flex-row flex-wrap justify-end gap-2">
            <Button testID="model-rebind-cancel" class="rounded-md bg-muted px-3 h-8 justify-center hover:bg-accent"
              onPress={()=>store.modelRebind.set(null)}><Text class="text-xs text-foreground">{session.modelRebind.cancel}</Text></Button>
            <Button testID="model-rebind-confirm" class="rounded-md bg-primary px-3 h-8 justify-center"
              onPress={()=>store.confirmModelRebind()}><Text class="text-xs text-primary-foreground">{session.modelRebind.confirm}</Text></Button>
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
