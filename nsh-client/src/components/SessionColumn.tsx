import { List, Text, View } from "nsh";
import { Button, Input, TextView } from "nsh/base";
import type { KaxStore } from "../store";
import type { PermissionModeName, TranscriptEntry, VendorName } from "../types";
import { basenameOf } from "../workspace";

const VENDORS: VendorName[] = ["claude", "codex", "gemini"];
const PERMISSION_MODES: PermissionModeName[] = ["ask", "auto", "plan", "bypass"];

function nextPermissionMode(current?: string): PermissionModeName {
  const idx = PERMISSION_MODES.indexOf((current || "ask").toLowerCase() as PermissionModeName);
  return PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length];
}

function TranscriptRow(props: { store: KaxStore; entry: () => TranscriptEntry }) {
  const { store, entry } = props;

  return (
    <View class="px-4 py-1.5 w-full items-center">
      <View class="w-full max-w-[800px]">
      {entry().kind === "user" ? (
        <View
          selectable
          class="self-end max-w-[85%] px-3.5 py-2.5 rounded-xl bg-accent gap-1"
        >
          <Text class="text-muted-foreground text-[11px] font-semibold">{entry().title || "You"}</Text>
          <Text class="text-foreground text-sm">{entry().text}</Text>
        </View>
      ) : entry().kind === "assistant" ? (
        <View class="px-1 py-1.5 gap-1">
          <Text class="text-muted-foreground text-[11px] font-semibold">Assistant</Text>
          <TextView
            markdown={entry().text}
            options={{ streaming: true }}
            selectable
            codeBlockActions={[{ id: "copy" }]}
            onLinkPress={(e) => store.openLinkInReference(e.url)}
          />
        </View>
      ) : entry().kind === "thought" ? (
        <View selectable class="px-3 py-2 rounded-lg bg-muted/40 gap-1">
          <Text class="text-muted-foreground text-[11px] font-semibold">Thinking</Text>
          <Text class="text-muted-foreground text-xs">{entry().text}</Text>
        </View>
      ) : entry().kind === "tool_call" ? (
        <View selectable class="px-3 py-2 rounded-lg bg-card border border-border/50 gap-1.5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-foreground text-xs font-mono font-semibold">
              {`Tool: ${entry().toolName || entry().title || "call"}`}
            </Text>
            {entry().filePath ? (
              <Button
                testID={`tool-open-file-${entry().id}`}
                class="px-2 py-0.5 rounded bg-accent hover:bg-primary/20"
                onPress={() => void store.openFileInReference(entry().filePath!, entry().fileLine)}
              >
                <Text class="text-foreground text-[11px] font-medium">
                  {entry().fileLine
                    ? `Open ${basenameOf(entry().filePath!)}:${entry().fileLine}`
                    : `Open ${basenameOf(entry().filePath!)}`}
                </Text>
              </Button>
            ) : null}
          </View>
          <Text class="text-muted-foreground text-xs font-mono line-clamp-12">
            {entry().text}
          </Text>
        </View>
      ) : entry().kind === "tool_result" ? (
        <View
          selectable
          class={
            entry().isError
              ? "px-3 py-2 rounded-lg bg-destructive/15 gap-1"
              : "px-3 py-2 rounded-lg bg-muted/30 gap-1"
          }
        >
          <Text
            class={
              entry().isError
                ? "text-destructive text-xs font-mono font-semibold"
                : "text-muted-foreground text-xs font-mono font-semibold"
            }
          >
            {`Result: ${entry().toolName || entry().title || "output"}`}
          </Text>
          <Text class="text-foreground/90 text-xs font-mono line-clamp-14">{entry().text}</Text>
        </View>
      ) : entry().kind === "subagent" ? (
        <View class="px-3 py-2 rounded-lg bg-card border border-border/50 flex-row items-center justify-between gap-2">
          <View class="flex-1 gap-0.5">
            <Text class="text-foreground text-xs font-semibold">
              {`Subagent: ${entry().title || "Worker"}`}
            </Text>
            <Text class="text-muted-foreground text-xs line-clamp-2">{entry().text}</Text>
          </View>
          {entry().subagentSessionId ? (
            <Button
              testID={`inspect-subagent-${entry().subagentSessionId}`}
              class="px-2.5 py-1 rounded bg-primary hover:bg-primary/90"
              onPress={() =>
                store.openSubagentInReference(entry().subagentSessionId!, entry().title)
              }
            >
              <Text class="text-primary-foreground text-xs font-medium">Inspect</Text>
            </Button>
          ) : null}
        </View>
      ) : entry().kind === "error" ? (
        <View selectable class="px-3 py-2 rounded-lg bg-destructive/15 gap-0.5">
          <Text class="text-destructive text-xs font-semibold">Error</Text>
          <Text class="text-destructive text-xs">{entry().text}</Text>
        </View>
      ) : (
        <View class="px-2 py-1 items-center">
          <Text class="text-muted-foreground text-[11px]">{entry().text}</Text>
        </View>
      )}
      </View>
    </View>
  );
}

/** Inline Draft Session Pane shown in the Session Column when creating a new chat. */
function DraftSessionPane(props: { store: KaxStore }) {
  const { store } = props;

  const targetMachines = () => {
    const out: { id: string; label: string }[] = [
      { id: store.daemonInfo()?.machineId || "local", label: "Local" },
    ];
    for (const m of store.remoteMachines()) {
      if (m.online) {
        out.push({ id: m.machineId, label: m.name || m.machineId.slice(0, 10) });
      }
    }
    return out;
  };

  return (
    <View testID="draft-session-pane" class="flex-1 items-center justify-center p-8">
      <View class="w-full max-w-lg p-5 rounded-lg bg-card border border-border gap-4">
        <View class="flex-row items-center justify-between">
          <Text class="text-foreground text-base font-semibold">Start a New Chat</Text>
          <Button
            testID="cancel-draft-btn"
            class="px-2 py-1 rounded bg-muted hover:bg-muted/80"
            onPress={() => store.cancelDraft()}
          >
            <Text class="text-muted-foreground text-xs">Cancel</Text>
          </Button>
        </View>

        {targetMachines().length > 1 ? (
          <View class="gap-1.5">
            <Text class="text-muted-foreground text-xs font-medium">Target Machine</Text>
            <View class="flex-row flex-wrap gap-1.5">
              {targetMachines().map((m) => (
                <Button
                  class={
                    store.spawnMachineId() === m.id
                      ? "px-2.5 py-1.5 rounded bg-primary"
                      : "px-2.5 py-1.5 rounded bg-muted hover:bg-muted/80"
                  }
                  onPress={() => store.spawnMachineId.set(m.id)}
                >
                  <Text
                    class={
                      store.spawnMachineId() === m.id
                        ? "text-primary-foreground text-xs font-semibold"
                        : "text-foreground text-xs"
                    }
                  >
                    {m.label}
                  </Text>
                </Button>
              ))}
            </View>
          </View>
        ) : null}

        <View class="gap-1.5">
          <Text class="text-muted-foreground text-xs font-medium">Agent Provider</Text>
          <View class="flex-row gap-2">
            {VENDORS.map((vendor) => (
              <Button
                testID={`draft-vendor-${vendor}`}
                class={
                  store.spawnVendor() === vendor
                    ? "flex-1 py-2 rounded bg-primary items-center"
                    : "flex-1 py-2 rounded bg-muted hover:bg-muted/80 items-center"
                }
                onPress={() => store.spawnVendor.set(vendor)}
              >
                <Text
                  class={
                    store.spawnVendor() === vendor
                      ? "text-primary-foreground text-xs font-semibold"
                      : "text-foreground text-xs"
                  }
                >
                  {vendor}
                </Text>
              </Button>
            ))}
          </View>
        </View>

        <View class="gap-1.5">
          <Text class="text-muted-foreground text-xs font-medium">Working Directory</Text>
          <Input
            testID="spawn-cwd-input"
            class="px-3 py-2 rounded border border-border bg-background text-foreground text-xs"
            placeholder="e.g. D:\kax"
            value={store.spawnCwd()}
            onChange={(e) => store.spawnCwd.set(e.value)}
            onSubmit={() => store.spawnNewSession()}
          />
        </View>

        <Button
          testID="spawn-submit-btn"
          class="py-2.5 rounded bg-primary hover:bg-primary/90 items-center"
          onPress={() => store.spawnNewSession()}
        >
          <Text class="text-primary-foreground text-sm font-semibold">Start Session</Text>
        </Button>
      </View>
    </View>
  );
}

/**
 * Session Column (I1):
 * The session is the window — holds exactly one active session (or inline draft)
 * with a hoisted 40px title bar, live presence badges, model & permission selectors,
 * and Reference Column triggers.
 */
export function SessionColumn(props: { store: KaxStore }) {
  const { store } = props;

  return (
    <View
      testID="workspace-session-column"
      class="flex-1 bg-background rounded-lg border border-border flex-col overflow-hidden"
    >
      {/* Hoisted Session Title Bar (40px tall, no session tabs) */}
      <View class="h-10 px-3 border-b border-border bg-card flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1">
          <Text testID="active-session-title" class="text-foreground font-semibold text-sm truncate">
            {store.draftMode()
              ? "New Chat"
              : store.activeSession()
                ? store.activeSession()?.title ||
                  store.activeSession()?.name ||
                  store.activeSession()?.sessionId
                : "Kax"}
          </Text>

          {!store.draftMode() && store.activeSession() ? (
            <View class="flex-row items-center gap-1">
              <View class="px-1.5 py-0.5 rounded bg-muted">
                <Text class="text-muted-foreground text-[10px]">
                  {store.machineDisplayName(
                    store.activeSession()!.machineId,
                    store.activeSession()!.origin,
                  )}
                </Text>
              </View>

              <Button
                testID="model-picker-toggle-btn"
                class="px-1.5 py-0.5 rounded bg-muted hover:bg-muted/80"
                onPress={() => store.modelPickerOpen.update((v) => !v)}
              >
                <Text class="text-foreground text-[11px]">
                  {`${store.activeSession()!.vendor} · ${store.activeSession()!.model || "default"}`}
                </Text>
              </Button>

              <Button
                testID="permission-mode-btn"
                class="px-1.5 py-0.5 rounded bg-muted hover:bg-muted/80"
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

          {/* Multi-human live presence indicator (Phase 4) */}
          {store.activeViewers().length > 0 ? (
            <View testID="presence-badge" class="px-1.5 py-0.5 rounded bg-emerald-500/15">
              <Text class="text-emerald-500 text-[10px] font-medium">
                {`${store.activeViewers().length} viewing`}
              </Text>
            </View>
          ) : null}
        </View>

        {/* Reference Column triggers & session controls */}
        <View class="flex-row items-center gap-1.5">
          {!store.draftMode() && store.activeSession() ? (
            <Button
              testID="interrupt-btn"
              class="px-2 py-1 rounded bg-red-500/15 hover:bg-red-500/25 border border-red-500/30"
              onPress={() => store.interruptActiveSession()}
            >
              <Text class="text-red-500 text-xs font-medium">Interrupt</Text>
            </Button>
          ) : null}

          <Button
            testID="open-diff-btn"
            class="px-2 py-1 rounded bg-muted hover:bg-muted/80"
            onPress={() => store.openDiffInReference(null)}
          >
            <Text class="text-foreground text-xs">Diff</Text>
          </Button>

          <Button
            testID="open-terminal-btn"
            class="px-2 py-1 rounded bg-muted hover:bg-muted/80"
            disabled={store.connectionState() !== "connected" && store.relayState() !== "connected"}
            onPress={() => void store.openTerminalInReference()}
          >
            <Text class="text-foreground text-xs">Terminal</Text>
          </Button>

          {!store.hasReferenceColumn() ? (
            <Button
              testID="open-previewer-btn"
              class="px-2 py-1 rounded bg-accent hover:bg-primary/25"
              onPress={() => store.openPreviewPlaceholder()}
            >
              <Text class="text-foreground text-xs font-medium">Split Reference</Text>
            </Button>
          ) : null}
        </View>
      </View>

      {/* Inline Model Picker Strip (Phase 3) */}
      {store.modelPickerOpen() && store.activeSession() ? (
        <View
          testID="model-picker-strip"
          class="px-3 py-2 border-b border-border bg-card/80 flex-row flex-wrap items-center gap-1.5"
        >
          <Text class="text-muted-foreground text-[11px] font-medium">Model:</Text>
          {store.activeVendorModels().map((m) => (
            <Button
              testID={`model-option-${m.id}`}
              class={
                (store.activeSession()?.model || "default") === m.id
                  ? "px-2 py-0.5 rounded bg-primary"
                  : "px-2 py-0.5 rounded bg-muted hover:bg-muted/80"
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

      {/* Subagent strip when active session has child sessions (Phase 3) */}
      {!store.draftMode() && store.activeSessionSubagents().length > 0 ? (
        <View class="px-3 py-1.5 border-b border-border bg-muted/30 flex-row flex-wrap items-center gap-1.5">
          <Text class="text-muted-foreground text-[11px] font-medium">Subagents:</Text>
          {store.activeSessionSubagents().map((child) => (
            <Button
              testID={`subagent-chip-${child.sessionId}`}
              class="px-2 py-0.5 rounded bg-primary/15 hover:bg-primary/25 border border-primary/30"
              onPress={() =>
                store.openSubagentInReference(
                  child.sessionId,
                  child.title || child.name,
                  child.vendor,
                )
              }
            >
              <Text class="text-primary text-[11px]">
                {child.title || child.name || child.sessionId.slice(0, 8)}
              </Text>
            </Button>
          ))}
        </View>
      ) : null}

      {/* Workspace Notice Banner (e.g. I4 12-tab cap notice) */}
      {store.workspaceNotice() ? (
        <View class="px-3 py-1.5 bg-amber-500/10 border-b border-amber-500/30 flex-row items-center justify-between gap-2">
          <Text class="text-amber-500 text-xs flex-1">{store.workspaceNotice()}</Text>
          <Button class="px-1.5 py-0.5 rounded" onPress={() => store.workspaceNotice.set(null)}>
            <Text class="text-amber-500 text-xs">×</Text>
          </Button>
        </View>
      ) : null}

      {store.draftMode() ? (
        <DraftSessionPane store={store} />
      ) : (
        <View class="flex-1 flex-col">
          {/* Virtualized Live Transcript */}
          <List
            testID="transcript-list"
            class="flex-1"
            contentClass="py-3"
            each={store.activeTranscript().entries}
            keyExtractor={(item) => item.id}
            initialScrollAtEnd
            empty={
              <View class="flex-1 items-center justify-center p-8 gap-2">
                <Text class="text-foreground text-sm font-medium">
                  {store.activeSession()
                    ? "Attached — waiting for transcript events"
                    : "Select a chat or press + New Chat"}
                </Text>
                <Text class="text-muted-foreground text-xs">
                  Native Shell (nsh) · Editor, DiffView, TextView, Terminal & E2E Multi-Machine Relay
                </Text>
              </View>
            }
          >
            {(item) => <TranscriptRow store={store} entry={item} />}
          </List>

          {/* Interactive Permission Approval Banner (FIFO head) */}
          {store.activeApprovals().length > 0 ? (
            <View
              testID="approval-banner"
              class="mx-4 mb-2 p-3 rounded-lg bg-amber-500/10 border border-amber-500/40 gap-2"
            >
              <Text class="text-amber-500 text-xs font-semibold">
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
                  class="px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500"
                  onPress={() =>
                    store.decidePermission(store.activeApprovals()[0], "allow", "once")
                  }
                >
                  <Text class="text-white text-xs font-medium">Allow Once</Text>
                </Button>
                <Button
                  testID="approve-session-btn"
                  class="px-3 py-1.5 rounded bg-primary hover:bg-primary/90"
                  onPress={() =>
                    store.decidePermission(store.activeApprovals()[0], "allow", "session")
                  }
                >
                  <Text class="text-primary-foreground text-xs font-medium">Allow Session</Text>
                </Button>
                <Button
                  testID="deny-approval-btn"
                  class="px-3 py-1.5 rounded bg-red-600 hover:bg-red-500"
                  onPress={() =>
                    store.decidePermission(store.activeApprovals()[0], "deny", "once")
                  }
                >
                  <Text class="text-white text-xs font-medium">Deny</Text>
                </Button>
              </View>
            </View>
          ) : null}

          {/* Centered Docked Message Composer (matching Tauri .chat-dock 50rem column) */}
          <View class="px-4 pb-3 pt-1.5 bg-background items-center">
            <View class="w-full max-w-[800px] p-2 rounded-xl bg-card border border-border/60 flex-row items-end gap-2">
              <Input
                testID="composer-input"
                class="flex-1 px-2.5 py-1.5 rounded-lg bg-transparent text-foreground text-sm"
                style={{ minHeight: 40, maxHeight: 140 }}
                multiline
                submitBehavior="submit"
                placeholder={
                  store.activeSession()
                    ? "Send a message (Enter to send, Shift+Enter for newline)..."
                    : "Select or start a chat to send messages..."
                }
                value={store.composerDraft()}
                onChange={(e) => store.composerDraft.set(e.value)}
                onSubmit={(e) => store.sendMessage(e.text)}
              />
              <Button
                testID="send-btn"
                class="px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 disabled:opacity-40"
                disabled={!store.activeSession() || !store.composerDraft().trim() || store.sending()}
                onPress={() => store.sendMessage()}
              >
                <Text class="text-primary-foreground text-sm font-medium">Send</Text>
              </Button>
            </View>
          </View>
        </View>
      )}
    </View>
  );
}
