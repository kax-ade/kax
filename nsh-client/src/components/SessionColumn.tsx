import { computed, List, signal, Text, View, windowSize } from "nsh";
import { Button, TextView } from "nsh/base";
import type { KaxStore } from "../store";
import type { TranscriptDisplayItem } from "../transcript";
import type { PermissionModeName } from "../types";
import { Icon } from "../ui/icons";
import { ICON_BTN_24, SUMMARY_PIN_MIN_PX } from "../ui/tokens";
import { SummaryCard } from "./summary/SummaryCard";
import { ComposerCard } from "./transcript/ComposerCard";
import { DraftPanel } from "./transcript/DraftPanel";
import { RoundNav } from "./transcript/RoundNav";
import { RunningPlan } from "./transcript/RunningPlan";
import { ToolRunBlock } from "./transcript/ToolRun";

const PERMISSION_MODES: PermissionModeName[] = ["ask", "auto", "plan", "bypass"];

function nextPermissionMode(current?: string): PermissionModeName {
  const idx = PERMISSION_MODES.indexOf((current || "ask").toLowerCase() as PermissionModeName);
  return PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length];
}

function DisplayRow(props: { store: KaxStore; item: () => TranscriptDisplayItem }) {
  const { store, item } = props;

  return (
    <View class="px-4 py-1 w-full items-center">
      <View class="w-full max-w-[800px]">
        {(() => {
          const cur = item();
          if (cur.kind === "time_divider") {
            return (
              <View class="py-2 items-center">
                <Text class="text-muted-foreground text-[11px]">{cur.label}</Text>
              </View>
            );
          }

          if (cur.kind === "tool_run") {
            return (
              <ToolRunBlock store={store} calls={cur.calls} results={cur.results} />
            );
          }

          const entry = cur.entry;
          if (entry.kind === "user") {
            return (
              <View
                selectable
                class="self-end max-w-[85%] px-3.5 py-2.5 rounded-xl bg-accent gap-0.5"
              >
                <Text class="text-muted-foreground text-[11px] font-medium">
                  {entry.title || "You"}
                </Text>
                <Text class="text-foreground text-sm">{entry.text}</Text>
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
              </View>
            );
          }

          if (entry.kind === "thought") {
            return (
              <View selectable class="px-3 py-1.5 rounded-md bg-muted/40 gap-0.5">
                <Text class="text-muted-foreground text-[11px] font-medium">Thinking</Text>
                <Text class="text-muted-foreground text-xs line-clamp-3">{entry.text}</Text>
              </View>
            );
          }

          if (entry.kind === "tool_result") {
            return (
              <View selectable class="px-3 py-2 rounded-md bg-muted/30 gap-1">
                <View class="flex-row items-center justify-between">
                  <Text class="text-muted-foreground text-xs font-mono font-medium">
                    {`Output · ${entry.toolName || entry.title || "result"}`}
                  </Text>
                  {entry.isError ? (
                    <Text class="text-destructive text-[11px] font-medium">Failed</Text>
                  ) : null}
                </View>
                <Text class="text-foreground/90 text-xs font-mono line-clamp-10">
                  {entry.text}
                </Text>
              </View>
            );
          }

          if (entry.kind === "subagent") {
            return (
              <View class="px-3 py-2 rounded-md bg-card border border-border flex-row items-center justify-between gap-2">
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
            <View class="px-2 py-1 items-center">
              <Text class="text-muted-foreground text-[11px]">{entry.text}</Text>
            </View>
          );
        })()}
      </View>
    </View>
  );
}

/**
 * Session Column (I1) with 1:1 Tauri Visual Parity:
 * - Hoisted 40px `SessionHeader` with sidebar restore button, model & permission pills,
 *   live presence avatars, `SummaryToggle`, Interrupt, Diff, Terminal, Split Reference
 * - Left `RoundNav` dot rail + centered `800px` (`50rem`) reading column + quiet `ToolRun` blocks
 * - Inline `RunningPlan` checklist + `ActivityLine`
 * - Responsive `288px` `SummaryCard` (pinned at >= 1144px or toggleable panel below)
 * - Centered `DraftPanel` with Recent Folders / unified docked `ComposerCard`
 */
export function SessionColumn(props: { store: KaxStore }) {
  const { store } = props;
  const activeRoundIndex = signal<number>(0);

  const sessionPaneEstimate = computed(() => {
    const railW = 60;
    const sidebarW = store.sidebarHidden() ? 0 : store.settings().sidebarWidth;
    const refW = store.hasReferenceColumn() ? 560 : 0;
    return Math.max(0, windowSize().width - railW - sidebarW - refW);
  });

  const pinSummary = computed(
    () =>
      !store.draftMode() &&
      store.activeSession() !== null &&
      store.summaryOpen() &&
      sessionPaneEstimate() >= SUMMARY_PIN_MIN_PX,
  );

  const showOverlaySummary = computed(
    () =>
      !store.draftMode() &&
      store.activeSession() !== null &&
      store.summaryOpen() &&
      sessionPaneEstimate() < SUMMARY_PIN_MIN_PX,
  );

  return (
    <View
      testID="workspace-session-column"
      class="flex-1 bg-background rounded-lg border border-border flex-col overflow-hidden"
    >
      {/* Hoisted Session Title Bar (40px tall, no session tabs) */}
      <View class="h-10 px-3 border-b border-divider bg-card flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1">
          {store.sidebarHidden() ? (
            <Button
              testID="header-restore-sidebar-btn"
              class={ICON_BTN_24}
              onPress={() => store.toggleSidebar()}
            >
              <Icon name="panelLeft" size={14} tone="muted" />
            </Button>
          ) : null}

          <Text testID="active-session-title" class="text-foreground font-semibold text-sm truncate">
            {store.draftMode()
              ? "New chat"
              : store.activeSession()
                ? store.activeSession()?.title ||
                  store.activeSession()?.name ||
                  store.activeSession()?.sessionId
                : "Kax"}
          </Text>

          {!store.draftMode() && store.activeSession() ? (
            <View class="flex-row items-center gap-1">
              <View class="px-1.5 py-0.5 rounded bg-accent">
                <Text class="text-muted-foreground text-[11px]">
                  {store.machineDisplayName(
                    store.activeSession()!.machineId,
                    store.activeSession()!.origin,
                  )}
                </Text>
              </View>

              <Button
                testID="model-picker-toggle-btn"
                class="px-2 py-0.5 rounded-md hover:bg-row-hover"
                onPress={() => store.modelPickerOpen.update((v) => !v)}
              >
                <Text class="text-foreground text-[11px] font-medium">
                  {`${store.activeSession()!.vendor} · ${store.activeSession()!.model || "default"}`}
                </Text>
              </Button>

              <Button
                testID="permission-mode-btn"
                class="px-2 py-0.5 rounded-md hover:bg-row-hover"
                onPress={() =>
                  store.setSessionPermissionMode(
                    nextPermissionMode(store.activeSession()?.permissionMode),
                  )
                }
              >
                <Text class="text-muted-foreground text-[11px]">
                  {`mode: ${store.activeSession()?.permissionMode || "ask"}`}
                </Text>
              </Button>
            </View>
          ) : null}

          {/* Multi-human live presence badge */}
          {store.activeViewers().length > 0 ? (
            <View testID="presence-badge" class="px-1.5 py-0.5 rounded bg-ok/15">
              <Text class="text-ok text-[11px] font-medium">
                {`${store.activeViewers().length} viewing`}
              </Text>
            </View>
          ) : null}
        </View>

        {/* Reference Column triggers & SummaryToggle */}
        <View class="flex-row items-center gap-1">
          {!store.draftMode() && store.activeSession() ? (
            <>
              <Button
                testID="interrupt-btn"
                class="px-2 py-1 rounded-md bg-destructive/15 hover:bg-destructive/25 flex-row items-center gap-1"
                onPress={() => store.interruptActiveSession()}
              >
                <Icon name="stop" size={12} tone="destructive" />
                <Text class="text-destructive text-xs font-medium">Stop</Text>
              </Button>

              <Button
                testID="summary-toggle-btn"
                class={
                  store.summaryOpen()
                    ? "w-6 h-6 rounded-md bg-row-selected items-center justify-center"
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
            </>
          ) : null}

          <Button
            testID="open-diff-btn"
            class="px-2 py-1 rounded-md hover:bg-row-hover flex-row items-center gap-1"
            onPress={() => store.openDiffInReference(null)}
          >
            <Icon name="gitBranch" size={13} tone="muted" />
            <Text class="text-foreground text-xs">Diff</Text>
          </Button>

          <Button
            testID="open-terminal-btn"
            class="px-2 py-1 rounded-md hover:bg-row-hover flex-row items-center gap-1 disabled:opacity-40"
            disabled={store.connectionState() !== "connected" && store.relayState() !== "connected"}
            onPress={() => void store.openTerminalInReference()}
          >
            <Icon name="terminal" size={13} tone="muted" />
            <Text class="text-foreground text-xs">Terminal</Text>
          </Button>

          {!store.hasReferenceColumn() ? (
            <Button
              testID="open-previewer-btn"
              class="px-2 py-1 rounded-md bg-accent hover:bg-row-selected flex-row items-center gap-1"
              onPress={() => store.openPreviewPlaceholder()}
            >
              <Icon name="split" size={13} tone="foreground" />
              <Text class="text-foreground text-xs font-medium">Split Reference</Text>
            </Button>
          ) : null}
        </View>
      </View>

      {/* Inline Model Picker Strip */}
      {store.modelPickerOpen() && store.activeSession() ? (
        <View
          testID="model-picker-strip"
          class="px-3 py-2 border-b border-divider bg-card flex-row flex-wrap items-center gap-1.5"
        >
          <Text class="text-muted-foreground text-[11px] font-medium">Model:</Text>
          {store.activeVendorModels().map((m) => (
            <Button
              testID={`model-option-${m.id}`}
              class={
                (store.activeSession()?.model || "default") === m.id
                  ? "px-2 py-0.5 rounded-md bg-primary"
                  : "px-2 py-0.5 rounded-md bg-muted hover:bg-row-hover"
              }
              onPress={() => store.setSessionModel(m.id)}
            >
              <Text
                class={
                  (store.activeSession()?.model || "default") === m.id
                    ? "text-primary-foreground text-[11px] font-medium"
                    : "text-foreground text-[11px]"
                }
              >
                {m.label}
              </Text>
            </Button>
          ))}
        </View>
      ) : null}

      {/* Workspace Notice Banner (e.g. I4 12-tab cap notice) */}
      {store.workspaceNotice() ? (
        <View class="px-3 py-1.5 bg-warn/15 border-b border-divider flex-row items-center justify-between gap-2">
          <Text class="text-warn text-xs flex-1">{store.workspaceNotice()}</Text>
          <Button class={ICON_BTN_24} onPress={() => store.workspaceNotice.set(null)}>
            <Icon name="x" size={12} tone="warn" />
          </Button>
        </View>
      ) : null}

      {store.draftMode() ? (
        <DraftPanel store={store} />
      ) : (
        <View class="flex-1 flex-row overflow-hidden">
          {/* Left 28px RoundNav dot rail */}
          <RoundNav
            rounds={() => store.activeTranscriptDisplay().rounds}
            activeRoundIndex={activeRoundIndex}
            running={() => Boolean(store.activeTranscript().activity)}
            onSelectRound={(idx) => activeRoundIndex.set(idx)}
          />

          {/* Center Transcript + RunningPlan + Approvals + Composer */}
          <View class="flex-1 flex-col overflow-hidden">
            {showOverlaySummary() ? (
              <View class="px-4 pt-2 items-end">
                <SummaryCard store={store} overlay />
              </View>
            ) : null}

            <List
              testID="transcript-list"
              class="flex-1"
              contentClass="py-3"
              each={store.activeTranscriptDisplay().items}
              keyExtractor={(item) => item.id}
              initialScrollAtEnd
              empty={
                <View class="flex-1 items-center justify-center p-8 gap-3">
                  <Text class="text-foreground text-sm font-medium">
                    {store.activeSession()
                      ? "Attached — waiting for transcript events"
                      : "Select a chat or start a new one"}
                  </Text>
                  <Text class="text-muted-foreground text-xs">
                    Kax Native Shell · Unified Session + Reference Workspace
                  </Text>
                  {!store.activeSession() ? (
                    <View class="flex-row items-center gap-2 pt-1">
                      <Button
                        class="px-3 py-1.5 rounded-md bg-primary hover:bg-primary/90"
                        disabled={
                          store.connectionState() !== "connected" &&
                          store.relayState() !== "connected"
                        }
                        onPress={() => store.openNewChatDraft()}
                      >
                        <Text class="text-primary-foreground text-xs font-medium">New chat</Text>
                      </Button>
                      <Button
                        class="px-3 py-1.5 rounded-md bg-card border border-border hover:bg-row-hover"
                        onPress={() => store.openWorkspacePage("home")}
                      >
                        <Text class="text-foreground text-xs font-medium">Open Home</Text>
                      </Button>
                    </View>
                  ) : null}
                </View>
              }
            >
              {(item) => <DisplayRow store={store} item={item} />}
            </List>

            {/* Live RunningPlan checklist + ActivityLine */}
            <RunningPlan
              steps={() => store.activeTranscript().plan}
              activity={() => store.activeTranscript().activity}
            />

            {/* Interactive Permission Approval Banner (FIFO head) */}
            {store.activeApprovals().length > 0 ? (
              <View class="px-4 pb-2 items-center">
                <View
                  testID="approval-banner"
                  class="w-full max-w-[800px] p-3 rounded-lg bg-warn/15 border border-warn/40 gap-2"
                >
                  <Text class="text-warn text-xs font-semibold">
                    {`Permission required (${store.activeApprovals().length} pending): ${store.activeApprovals()[0].toolName}`}
                  </Text>
                  <Text class="text-foreground text-xs">{store.activeApprovals()[0].summary}</Text>
                  {store.activeApprovals()[0].rawInput ? (
                    <Text class="text-muted-foreground text-[11px] font-mono line-clamp-4">
                      {store.activeApprovals()[0].rawInput}
                    </Text>
                  ) : null}
                  <View class="flex-row gap-2">
                    <Button
                      testID="approve-once-btn"
                      class="px-3 py-1.5 rounded-md bg-ok hover:bg-ok/90"
                      onPress={() =>
                        store.decidePermission(store.activeApprovals()[0], "allow", "once")
                      }
                    >
                      <Text class="text-background text-xs font-medium">Allow Once</Text>
                    </Button>
                    <Button
                      testID="approve-session-btn"
                      class="px-3 py-1.5 rounded-md bg-primary hover:bg-primary/90"
                      onPress={() =>
                        store.decidePermission(store.activeApprovals()[0], "allow", "session")
                      }
                    >
                      <Text class="text-primary-foreground text-xs font-medium">
                        Allow Session
                      </Text>
                    </Button>
                    <Button
                      testID="deny-approval-btn"
                      class="px-3 py-1.5 rounded-md bg-destructive hover:bg-destructive/90"
                      onPress={() =>
                        store.decidePermission(store.activeApprovals()[0], "deny", "once")
                      }
                    >
                      <Text class="text-destructive-foreground text-xs font-medium">Deny</Text>
                    </Button>
                  </View>
                </View>
              </View>
            ) : null}

            {/* Unified Docked Composer Card */}
            <ComposerCard store={store} />
          </View>

          {/* Pinned 288px Right Summary Card (`>= 1144px` session pane) */}
          {pinSummary() ? <SummaryCard store={store} /> : null}
        </View>
      )}
    </View>
  );
}
