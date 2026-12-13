import { Clipboard, computed, effect, List, signal, Text, View, type ListRef } from "nsh";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import { BranchDialog } from "./transcript/BranchDialog";
import type { TranscriptEntry } from "../types";
import { Button, Input, Menu, MenuItem, MenuSeparator, TextView, Tooltip } from "nsh/base";
import { FONT_MONO } from "../fonts";
import type { KaxStore } from "../store";
import type { TranscriptDisplayItem } from "../transcript";
import type { PermissionModeName, PresenceViewer } from "../types";
import { Icon, MenuCheck } from "../ui/icons";
import { ProviderIcon, providerLabel } from "../ui/ProviderIcon";
import { elapsedMs, elapsedParts } from "../../../packages/client/src/components/transcript/elapsed";
import {
  ICON_BTN_24,
  MENU_ITEM_CLASS,
  MENU_POPUP_CLASS,
  MENU_SEP_CLASS,
  SUMMARY_PIN_MIN_PX,
  TOOLTIP_CLASS,
} from "../ui/tokens";
import { WindowControls } from "./chrome/WindowControls";
import { SummaryCard } from "./summary/SummaryCard";
import { ComposerCard } from "./transcript/ComposerCard";
import { DraftPanel } from "./transcript/DraftPanel";
import { RoundNav } from "./transcript/RoundNav";
import { RunningPlan } from "./transcript/RunningPlan";
import { ToolRunBlock } from "./transcript/ToolRun";

const PERMISSION_MODES: PermissionModeName[] = ["ask", "auto", "plan", "bypass"];

function viewerInitials(viewer: PresenceViewer): string {
  const src = (viewer.name || viewer.userId || "?").trim();
  const parts = src.split(/[\s\-_]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

function HeaderTooltip(props: { label: string }) {
  return (
    <Tooltip placement="bottom" offset={6} class={TOOLTIP_CLASS}>
      <Text class="text-popover-foreground text-xs">{props.label}</Text>
    </Tooltip>
  );
}

function QuietThoughtRow(props: { text: string }) {
  const expanded = signal(false);
  return (
    <View class="w-full gap-1">
      <Button
        class="py-0.5 px-1 rounded-sm hover:bg-accent/60 flex-row items-center gap-1.5"
        onPress={() => expanded.update((v) => !v)}
      >
        <Text class="text-muted-foreground text-xs">Thought</Text>
        <Icon name={expanded() ? "chevronDown" : "chevronRight"} size={12} tone="muted" />
      </Button>
      {expanded() ? (
        <View selectable class="ml-2 px-2.5 py-1.5 rounded-md bg-muted/40">
          <Text class="text-muted-foreground text-xs">{props.text}</Text>
        </View>
      ) : null}
    </View>
  );
}

function ResponseHeader(props: { store: KaxStore; row: Extract<TranscriptDisplayItem, { kind: "response" }>; pinned?: boolean }) {
  const { store, row } = props;
  const running = () => row.latest && !!store.activeTranscript().activity;
  const clock = signal(Date.now());
  effect(() => {
    if (!running()) return;
    clock.set(Date.now());
    const timer = setInterval(() => clock.set(Date.now()), 1000);
    return () => clearInterval(timer);
  });
  const label = () => {
    const sess = store.activeSession();
    const ms = row.anchor.kind === "user"
      ? elapsedMs(row.anchor.ts, running() ? new Date(clock()).toISOString() : row.end)
      : undefined;
    const parts = [sess?.vendor ? providerLabel(sess.vendor) : "Assistant", sess?.model];
    if (ms !== undefined) {
      const p = elapsedParts(ms);
      const duration = p.unit === "hours" ? `${p.hours}h ${p.minutes}m` :
        p.unit === "minutes" ? `${p.minutes}m ${p.seconds}s` : `${p.seconds}s`;
      parts.push(`${running() ? "cooking" : "cooked"} for ${duration}`);
    }
    return parts.filter(Boolean).join(" · ");
  };
  return (
    <View class="mx-1 pt-4 pb-2 border-b border-border/50">
      <Button testID={`${props.pinned ? "pinned-" : ""}round-header-${row.anchor.id}`} disabled={!row.collapsible}
        class="group flex-row items-center gap-1.5"
        onPress={() => store.toggleRound(row.anchor)}>
        <ProviderIcon vendor={store.activeSession()?.vendor ?? ""} working={running()} />
        <Text class="text-muted-foreground text-xs group-hover:text-foreground shrink truncate">{label()}</Text>
        {row.collapsible ? <Text class="text-muted-foreground text-xs opacity-60">{row.expanded ? "▾" : "▸"}</Text> : null}
      </Button>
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
  const sent = new Date(props.entry.ts);
  return <View class={"flex-row flex-wrap items-center min-h-6 gap-0.5 "+(user ?
    "self-end opacity-0 group-hover:opacity-100 group-focus-within:opacity-100" : "")}>
    {user && Number.isFinite(sent.getTime()) ?
      <Text class="text-xs text-muted-foreground mr-1.5">{sent.toLocaleTimeString(undefined,{hour:"numeric",minute:"2-digit"})}</Text> : null}
    {props.entry.text ? <Button class={ICON_BTN_24} accessibilityLabel={copyLabel()} onPress={copy}
      tooltip={<HeaderTooltip label={copyLabel()}/>}>
      <Icon name={state() === "copied" ? "check" : "copy"} size={14} tone="muted"/>
    </Button> : null}
    {state() === "failed" ? <Text class="text-xs text-destructive">{labels.copyFailed}</Text> : null}
    {props.store.branch.available() ? <Button class={ICON_BTN_24} accessibilityLabel={branchLabel}
      tooltip={<HeaderTooltip label={branchLabel}/>} onPress={()=>props.store.branch.open(props.entry)}>
      <Icon name="split" size={14} tone="muted"/>
    </Button> : null}
  </View>;
}

function DisplayRow(props: { store: KaxStore; item: () => TranscriptDisplayItem }) {
  const { store, item } = props;

  return (
    <View class={item().kind === "response" ? "px-4 py-1 w-full items-center bg-background" : "px-4 py-1 w-full items-center"}>
      <View class="w-full max-w-[800px]">
        {(() => {
          const cur = item();
          if (cur.kind === "response") return <ResponseHeader store={store} row={cur} />;
          if (cur.kind === "time_divider") {
            return (
              <View class="py-2 items-center">
                <Text class="text-muted-foreground text-[11px]">{cur.label}</Text>
              </View>
            );
          }

          if (cur.kind === "tool_run") {
            return (
              <ToolRunBlock store={store} calls={() => cur.calls} results={() => cur.results} />
            );
          }

          const entry = cur.entry;
          if (entry.kind === "user") {
            const mine = !entry.title || entry.title === "You";
            return (
              <View class="group w-full items-end gap-0.5 py-1">
                <Text class="text-primary-ink text-[11px] font-medium pr-1">
                  {entry.title || "You"}
                </Text>
                <View
                  selectable
                  class={
                    mine
                      ? "max-w-[85%] px-3.5 py-2 rounded-2xl bg-primary"
                      : "max-w-[85%] px-3.5 py-2 rounded-2xl bg-primary/25"
                  }
                >
                  <Text
                    class={
                      mine
                        ? "text-primary-foreground text-sm"
                        : "text-foreground text-sm"
                    }
                  >
                    {entry.text}
                  </Text>
                </View>
                <MessageActions store={store} entry={entry}/>
              </View>
            );
          }

          if (entry.kind === "assistant") {
            return (
              <View class="px-1 py-1.5 gap-1">
                <TextView
                  markdown={entry.text}
                  options={{ streaming: true }}
                  selectable
                  codeBlockActions={[{ id: "copy" }]}
                  onLinkPress={(e) => store.openLinkInReference(e.url)}
                />
                <MessageActions store={store} entry={entry}/>
              </View>
            );
          }

          if (entry.kind === "thought") {
            return <QuietThoughtRow text={entry.text} />;
          }

          if (entry.kind === "tool_result") {
            return (
              <View selectable class="px-3 py-2 rounded-md bg-muted/30 gap-1">
                <View class="flex-row items-center justify-between">
                  <Text
                    style={{ fontFamily: FONT_MONO }}
                    class="text-muted-foreground text-xs font-medium"
                  >
                    {`Output · ${entry.toolName || entry.title || "result"}`}
                  </Text>
                  {entry.isError ? (
                    <Text class="text-destructive text-[11px] font-medium">Failed</Text>
                  ) : null}
                </View>
                <Text
                  style={{ fontFamily: FONT_MONO }}
                  class="text-foreground/90 text-xs line-clamp-10"
                >
                  {entry.text}
                </Text>
              </View>
            );
          }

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
      if (row.kind === "response") return i > 0 || firstVisible() > 0 ? row : undefined;
    }
  });
  const measuredPaneWidth = signal<number>(0);
  const titleDraft = signal<string>("");
  const titleFocused = signal<boolean>(false);
  let transcriptListRef: ListRef | undefined;

  // Keep inline title input synchronized with active session unless user is editing it.
  effect(() => {
    const sess = store.activeSession();
    const display = sess ? sess.title || sess.name || sess.sessionId : "";
    if (!titleFocused()) {
      titleDraft.set(display);
    }
  });

  function commitTitleRename() {
    titleFocused.set(false);
    const sess = store.activeSession();
    if (!sess) return;
    const next = titleDraft().trim();
    const current = sess.title || sess.name || sess.sessionId;
    if (!next || next === current) {
      titleDraft.set(current);
      return;
    }
    store.renameSession(sess.sessionId, next);
  }

  function jumpToRound(roundIdx: number) {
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

  const isWideForPinnedSummary = computed(
    () => measuredPaneWidth() >= SUMMARY_PIN_MIN_PX,
  );

  const pinSummary = computed(
    () =>
      !store.draftMode() &&
      store.activeSession() !== null &&
      store.summaryOpen() &&
      isWideForPinnedSummary(),
  );

  const showOverlaySummary = computed(
    () =>
      !store.draftMode() &&
      store.activeSession() !== null &&
      store.summaryOpen() &&
      !isWideForPinnedSummary(),
  );

  const sessionRunning = () => {
    const st = (store.activeSession()?.status || "").toLowerCase();
    return (
      st.includes("busy") ||
      st.includes("stream") ||
      store.activeTranscript().activity !== null
    );
  };

  const compactHeader = computed(
    () => measuredPaneWidth() > 0 && measuredPaneWidth() < 560,
  );

  const narrowHeader = computed(
    () => measuredPaneWidth() > 0 && measuredPaneWidth() < 440,
  );

  const titleMaxWidth = () => (narrowHeader() ? 110 : compactHeader() ? 200 : 480);

  return (
    <View
      testID="workspace-session-column"
      class="relative flex-1 bg-background rounded-lg flex-col overflow-hidden"
      onLayout={(e) => {
        if (e.bounds.size.width > 0) {
          measuredPaneWidth.set(e.bounds.size.width);
        }
      }}
    >
      {/* Hoisted 40px SessionHeader matching `packages/client/src/components/SessionHeader.tsx` */}
      <View class="h-10 pl-3 bg-background flex-row items-center gap-1 overflow-hidden">
        {store.sidebarHidden() ? (
          <Button
            testID="header-restore-sidebar-btn"
            accessibilityLabel="Show sidebar"
            tooltip={<HeaderTooltip label="Show sidebar (Ctrl+B)" />}
            class={ICON_BTN_24}
            onPress={() => store.toggleSidebar()}
          >
            <Icon name="panelLeft" size={15} tone="muted" />
          </Button>
        ) : null}

        {/* Inline-editable session title (or static "New chat" when in draft) */}
        {!store.draftMode() && store.activeSession() ? (
          <Input
            testID="active-session-title"
            accessibilityLabel="Session title"
            style={{
              width: Math.min(titleMaxWidth(), Math.max(64, titleDraft().length * 9 + 20)),
            }}
            class="px-1.5 py-0.5 rounded-md bg-transparent hover:bg-accent focus:bg-accent text-foreground text-base font-semibold tracking-tight"
            value={titleDraft()}
            onFocus={() => titleFocused.set(true)}
            onChange={(e) => titleDraft.set(e.value)}
            onBlur={() => commitTitleRename()}
            onSubmit={() => commitTitleRename()}
          />
        ) : (
          <Text
            testID="active-session-title"
            class="text-foreground text-base font-semibold tracking-tight px-1 truncate"
          >
            {store.draftMode() ? "New chat" : "Kax"}
          </Text>
        )}

        {/* Window DragSpacer between title and right-side actions (`SessionHeader.tsx:304`) */}
        <View
          class={narrowHeader() ? "flex-1 h-full min-w-[12px]" : "flex-1 h-full min-w-[24px]"}
          desktop={{ windowDrag: true }}
        />

        {/* Right-side compact controls (responsive folding below 560px / 440px) */}
        <View class="flex-row items-center gap-1 pr-2">
          {/* Compact SessionModeBadge (`CHAT` + status pill opening Model/Mode popover) */}
          {!store.draftMode() && store.activeSession() && !narrowHeader() ? (
            <Menu
              placement="bottom"
              align="end"
              offset={4}
              popupClass={`w-64 ${MENU_POPUP_CLASS}`}
              trigger={
                <Button
                  testID="session-mode-badge"
                  class="h-6 px-2 rounded-md bg-accent/80 hover:bg-accent flex-row items-center gap-1.5"
                >
                  <Text class="text-muted-foreground text-[10px] font-semibold uppercase tracking-wide">
                    CHAT
                  </Text>
                  <View
                    class={
                      sessionRunning()
                        ? "w-1.5 h-1.5 rounded-full bg-ok"
                        : "w-1.5 h-1.5 rounded-full bg-muted-foreground/50"
                    }
                  />
                  {!compactHeader() ? (
                    <Text class="text-foreground text-[11px] font-medium">
                      {sessionRunning() ? "Running" : store.activeSession()?.done ? "Done" : "Idle"}
                    </Text>
                  ) : null}
                </Button>
              }
            >
              <View class="px-2 py-1">
                <Text class="text-muted-foreground text-[10px] font-medium uppercase tracking-wide">
                  {`Provider · ${store.activeSession()!.vendor}`}
                </Text>
              </View>
              {(store.activeVendorModels().length > 0
                ? store.activeVendorModels()
                : [{ id: "default", vendor: store.activeSession()!.vendor, label: "Default" }]
              ).map((m) => {
                const selected = (store.activeSession()?.model || "default") === m.id;
                return (
                  <MenuItem
                    class={MENU_ITEM_CLASS}
                    onSelect={() => store.setSessionModel(m.id)}
                  >
                    <MenuCheck selected={selected} />
                    <Text class="text-popover-foreground text-xs flex-1 truncate">
                      {m.label || m.id}
                    </Text>
                  </MenuItem>
                );
              })}

              <MenuSeparator class={MENU_SEP_CLASS} />
              <View class="px-2 py-1">
                <Text class="text-muted-foreground text-[10px] font-medium uppercase tracking-wide">
                  Permission mode
                </Text>
              </View>
              {PERMISSION_MODES.map((mode) => {
                const active = (store.activeSession()?.permissionMode || "ask") === mode;
                return (
                  <MenuItem
                    class={MENU_ITEM_CLASS}
                    onSelect={() => store.setSessionPermissionMode(mode)}
                  >
                    <MenuCheck selected={active} />
                    <Text class="text-popover-foreground text-xs capitalize">{mode}</Text>
                  </MenuItem>
                );
              })}
            </Menu>
          ) : null}

          {!store.draftMode() && store.activeSession()?.suspension ?
            <View tooltip={<HeaderTooltip label={store.activeSession()?.suspension?.reason === "rewound" ?
              session.rewind.suspended : session.providerFork.suspended}/>}>
              <Text class="text-muted-foreground text-xs">{session.providerFork.suspendedLabel}</Text>
            </View> : null}
          {!store.draftMode() && store.activeSession()?.branchedFrom ? <BranchOrigin store={store}/> : null}

          {/* SummaryToggle (`ListTodo` 24px ghost button) */}
          {!store.draftMode() && store.activeSession() ? (
            <Button
              testID="summary-toggle-btn"
              accessibilityLabel="Toggle summary"
              tooltip={<HeaderTooltip label={store.summaryOpen() ? "Hide summary" : "Show summary"} />}
              class={
                store.summaryOpen()
                  ? "w-6 h-6 rounded-md bg-accent items-center justify-center"
                  : ICON_BTN_24
              }
              onPress={() => store.toggleSummary()}
            >
              <Icon
                name="listTodo"
                size={14}
                tone={store.summaryOpen() ? "foreground" : "muted"}
              />
            </Button>
          ) : null}

          {/* FolderOpen button (`SessionHeader.tsx:350`, folds into `...` below 560px) */}
          {!compactHeader() && !store.draftMode() && store.activeSession()?.cwd ? (
            <Button
              testID="open-files-btn"
              accessibilityLabel="Open workspace files"
              tooltip={<HeaderTooltip label="Workspace files" />}
              class={ICON_BTN_24}
              onPress={() => {
                void store.loadDirectory(store.activeSession()!.cwd);
                store.openPreviewPlaceholder();
              }}
            >
              <Icon name="folderOpen" size={14} tone="muted" />
            </Button>
          ) : null}

          {/* Split Reference toggle icon button (folds into `...` below 560px) */}
          {!compactHeader() && !store.hasReferenceColumn() ? (
            <Button
              testID="open-previewer-btn"
              accessibilityLabel="Toggle reference pane"
              tooltip={<HeaderTooltip label="Open reference pane (Ctrl+\\)" />}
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
                accessibilityLabel="More actions"
                tooltip={<HeaderTooltip label="More actions" />}
                class={ICON_BTN_24}
              >
                <Icon name="moreHorizontal" size={14} tone="muted" />
              </Button>
            }
          >
            {compactHeader() && !store.draftMode() && store.activeSession()?.cwd ? (
              <MenuItem
                class={MENU_ITEM_CLASS}
                onSelect={() => {
                  void store.loadDirectory(store.activeSession()!.cwd);
                  store.openPreviewPlaceholder();
                }}
              >
                <Icon name="folderOpen" size={14} tone="muted" />
                <Text class="text-popover-foreground text-xs flex-1">Workspace files</Text>
              </MenuItem>
            ) : null}

            {compactHeader() && !store.hasReferenceColumn() ? (
              <MenuItem
                class={MENU_ITEM_CLASS}
                onSelect={() => store.openPreviewPlaceholder()}
              >
                <Icon name="split" size={14} tone="muted" />
                <Text class="text-popover-foreground text-xs flex-1">Open reference pane</Text>
              </MenuItem>
            ) : null}

            <MenuItem
              testID="open-diff-btn"
              class={MENU_ITEM_CLASS}
              onSelect={() => store.openDiffInReference(null)}
            >
              <Icon name="gitBranch" size={14} tone="muted" />
              <Text class="text-popover-foreground text-xs flex-1">Open Git diff</Text>
              <Text class="text-muted-foreground text-[10px]">Ctrl+G</Text>
            </MenuItem>

            <MenuItem
              testID="open-terminal-btn"
              disabled={store.connectionState() !== "connected" && store.relayState() !== "connected"}
              class={MENU_ITEM_CLASS}
              onSelect={() => void store.openTerminalInReference()}
            >
              <Icon name="terminal" size={14} tone="muted" />
              <Text class="text-popover-foreground text-xs flex-1">Open terminal</Text>
              <Text class="text-muted-foreground text-[10px]">Ctrl+J</Text>
            </MenuItem>

            {!store.draftMode() && store.activeSession() ? (
              <>
                <MenuSeparator class={MENU_SEP_CLASS} />
                {store.branch.available() ? <MenuItem testID="session-branch" class={MENU_ITEM_CLASS}
                  onSelect={()=>store.branch.open()}>
                  <Icon name="split" size={14} tone="muted"/>
                  <Text class="text-popover-foreground text-xs flex-1">{session.branch.headerFromHere}</Text>
                </MenuItem> : null}
                <MenuItem
                  testID="interrupt-btn"
                  destructive
                  class={MENU_ITEM_CLASS}
                  onSelect={() => store.interruptActiveSession()}
                >
                  <Icon name="stop" size={14} tone="destructive" />
                  <Text class="text-destructive text-xs flex-1">Stop agent</Text>
                </MenuItem>
                <MenuItem
                  testID="session-header-archive"
                  class={MENU_ITEM_CLASS}
                  onSelect={() => store.archiveSession(store.activeSession()!.sessionId)}
                >
                  <Icon name="archive" size={14} tone="muted" />
                  <Text class="text-popover-foreground text-xs flex-1">Archive chat</Text>
                </MenuItem>
              </>
            ) : null}
          </Menu>

          {/* Circular PresenceAvatars (`PresenceAvatars.tsx`, hidden below 440px) */}
          {!narrowHeader() && store.activeViewers().length > 0 ? (
            <View testID="presence-badge" class="flex-row items-center gap-0.5 pl-1">
              {store
                .activeViewers()
                .slice(0, 3)
                .map((viewer) => (
                  <View
                    tooltip={<HeaderTooltip label={viewer.name || viewer.userId} />}
                    class="w-5 h-5 rounded-full bg-accent border border-border items-center justify-center"
                  >
                    <Text class="text-foreground text-[9px] font-semibold">
                      {viewerInitials(viewer)}
                    </Text>
                  </View>
                ))}
              {store.activeViewers().length > 3 ? (
                <View class="w-5 h-5 rounded-full bg-muted items-center justify-center">
                  <Text class="text-muted-foreground text-[9px] font-semibold">
                    {`+${store.activeViewers().length - 3}`}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>

        {/* Right-hand WindowControls when SessionColumn owns the top-right edge */}
        {!store.hasReferenceColumn() ? <WindowControls /> : null}
      </View>

      {/* Main Session Body: Inline DraftPanel OR Live Transcript + RoundNav + SummaryCard */}
      {store.draftMode() ? (
        <DraftPanel store={store} />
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

          {/* Pending Approval Queue Bar */}
          {store.activeApprovals().length > 0 ? (
            <View class="mx-4 mt-2 p-3 rounded-lg bg-warn/10 border border-warn/40 gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-1.5">
                  <Icon name="shield" size={14} tone="warn" />
                  <Text class="text-warn text-xs font-semibold">
                    {`Approval required · ${store.activeApprovals()[0].toolName}`}
                  </Text>
                </View>
                {store.activeApprovals().length > 1 ? (
                  <Text class="text-warn text-[11px]">
                    {`+${store.activeApprovals().length - 1} queued`}
                  </Text>
                ) : null}
              </View>
              <Text class="text-foreground text-xs">
                {store.activeApprovals()[0].summary}
              </Text>
              {store.activeApprovals()[0].rawInput ? (
                <Text
                  style={{ fontFamily: FONT_MONO }}
                  class="text-muted-foreground text-xs line-clamp-4"
                >
                  {store.activeApprovals()[0].rawInput}
                </Text>
              ) : null}
              <View class="flex-row items-center gap-2 pt-0.5">
                <Button
                  testID="approve-once-btn"
                  disabled={!!store.composerBlock()}
                  class="px-3 py-1 rounded-md bg-ok hover:bg-ok/90"
                  onPress={() =>
                    store.decidePermission(
                      store.activeApprovals()[0],
                      "allow",
                      "once",
                    )
                  }
                >
                  <Text class="text-primary-foreground text-xs font-semibold">Allow once</Text>
                </Button>
                <Button
                  testID="approve-session-btn"
                  disabled={!!store.composerBlock()}
                  class="px-3 py-1 rounded-md bg-accent hover:bg-row-selected"
                  onPress={() =>
                    store.decidePermission(
                      store.activeApprovals()[0],
                      "allow",
                      "session",
                    )
                  }
                >
                  <Text class="text-foreground text-xs font-medium">Allow for session</Text>
                </Button>
                <Button
                  testID="deny-approval-btn"
                  disabled={!!store.composerBlock()}
                  class="px-3 py-1 rounded-md bg-destructive hover:bg-destructive/90"
                  onPress={() =>
                    store.decidePermission(
                      store.activeApprovals()[0],
                      "deny",
                      "once",
                    )
                  }
                >
                  <Text class="text-destructive-foreground text-xs font-semibold">Deny</Text>
                </Button>
              </View>
            </View>
          ) : null}

          {/* Center Transcript Row: RoundNav + Virtualized List + optional pinned SummaryCard */}
          <View class="flex-1 flex-row">
            <RoundNav
              rounds={() => store.activeTranscriptDisplay().rounds}
              visibleRounds={visibleRounds}
              running={() => sessionRunning()}
              onSelectRound={(idx) => jumpToRound(idx)}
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
                keyExtractor={(item) => item.id}
                initialScrollAtEnd
                onViewableItemsChange={(e) => {
                  const rows = e.viewableItems.map(item => item.index).sort((a, b) => a - b);
                  firstVisible.set(rows[0] ?? 0);
                  visibleRows.set(rows);
                }}
                empty={
                  <View class="flex-1 items-center justify-center p-10 gap-2">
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
                  </View>
                }
              >
                {(item) => <DisplayRow store={store} item={item} />}
              </List>
              {pinnedResponse() ? (
                <View class="absolute top-0 left-0 right-0 px-4 py-1 items-center bg-background">
                  <View class="w-full max-w-[800px]">
                    <ResponseHeader store={store} row={pinnedResponse()!} pinned />
                  </View>
                </View>
              ) : null}

              {/* Inline RunningPlan & ActivityLine docked directly above ComposerCard */}
              {sessionRunning() ? (
                <RunningPlan
                  steps={() => store.activeTranscript().plan}
                  activity={() => store.activeTranscript().activity}
                />
              ) : null}
              <ComposerCard store={store} />
            </View>

            {/* Pinned 288px SummaryCard at >= 1144px measured pane width */}
            {pinSummary() ? <SummaryCard store={store} /> : null}
          </View>

          {/* True floating SummaryCard overlay on narrow panes (< 1144px, never shifts transcript) */}
          {showOverlaySummary() ? (
            <View class="absolute top-2 right-3 z-20">
              <SummaryCard store={store} overlay />
            </View>
          ) : null}

        </View>
      )}
      <BranchDialog store={store}/>
    </View>
  );
}
