import { computed, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { KaxStore } from "../../store";
import type { PermissionModeName } from "../../types";
import { Icon } from "../../ui/icons";
import { COMPOSER_CARD } from "../../ui/tokens";

const PERMISSION_MODES: PermissionModeName[] = ["ask", "auto", "plan", "bypass"];

function nextPermissionMode(current?: string): PermissionModeName {
  const idx = PERMISSION_MODES.indexOf((current || "ask").toLowerCase() as PermissionModeName);
  return PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length];
}

interface SlashCommandDef {
  command: string;
  description: string;
  run: (store: KaxStore) => void;
}

const SLASH_COMMANDS: SlashCommandDef[] = [
  { command: "/diff", description: "Open Git diff in Reference Column", run: (s) => s.openDiffInReference(null) },
  { command: "/terminal", description: "Open live PTY terminal", run: (s) => void s.openTerminalInReference() },
  { command: "/new", description: "Start a new chat draft", run: (s) => s.openNewChatDraft() },
  { command: "/search", description: "Search all conversations", run: (s) => s.openWorkspacePage("search") },
  { command: "/projects", description: "Open Projects page", run: (s) => s.openWorkspacePage("projects") },
  { command: "/plugins", description: "Open Plugins & Native Extensions", run: (s) => s.openWorkspacePage("plugins") },
  { command: "/settings", description: "Open App Settings", run: (s) => s.openSettings("appearance") },
  { command: "/model", description: "Toggle model picker", run: (s) => s.modelPickerOpen.update((v) => !v) },
];

/**
 * Unified docked Composer Card (`packages/client/src/components/composer-chrome.ts` parity):
 * - Same `COMPOSER_CARD` shape as `DraftPanel`, aligned to the 800px (`50rem`) chat column
 * - Inline `/` Slash Command popover & `@` file mention popover
 * - Single bottom toolbar row: Model pill, Permission pill, `/` & `@` quick buttons,
 *   `ContextMeter` turn count, and Send / Stop action.
 */
export function ComposerCard(props: { store: KaxStore }) {
  const { store } = props;

  const slashMatches = computed<SlashCommandDef[]>(() => {
    const val = store.composerDraft().trim();
    if (!val.startsWith("/")) return [];
    const q = val.toLowerCase();
    return SLASH_COMMANDS.filter((c) => c.command.startsWith(q));
  });

  const mentionMatches = computed(() => {
    const val = store.composerDraft();
    const match = val.match(/@([^\s@]*)$/);
    if (!match) return [];
    const q = match[1].toLowerCase();
    return store
      .dirEntries()
      .filter((e) => !e.isDir && e.name.toLowerCase().includes(q))
      .slice(0, 6);
  });

  function applyMention(fileName: string) {
    const val = store.composerDraft();
    store.composerDraft.set(val.replace(/@[^\s@]*$/, `@${fileName} `));
  }

  function submitText(raw?: string) {
    const text = (raw ?? store.composerDraft()).trim();
    if (!text) return;
    if (text.startsWith("/")) {
      const exact = SLASH_COMMANDS.find((c) => c.command === text.toLowerCase());
      if (exact) {
        store.composerDraft.set("");
        exact.run(store);
        return;
      }
    }
    store.sendMessage(text);
  }

  const entryCount = () => store.activeTranscript().entries.length;

  return (
    <View class="px-4 pb-3 pt-1.5 bg-background items-center">
      <View class="w-full max-w-[800px] gap-1.5">
        {/* Inline Slash Command Popover (`SlashCommandMenu.tsx` parity) */}
        {slashMatches().length > 0 ? (
          <View
            testID="slash-command-menu"
            class="p-1.5 rounded-lg bg-popover border border-border gap-0.5"
          >
            {slashMatches().map((item) => (
              <Button
                testID={`slash-cmd-${item.command.slice(1)}`}
                class="px-2.5 py-1.5 rounded-md hover:bg-row-hover flex-row items-center justify-between gap-2"
                onPress={() => {
                  store.composerDraft.set("");
                  item.run(store);
                }}
              >
                <Text class="text-foreground text-xs font-mono font-semibold">
                  {item.command}
                </Text>
                <Text class="text-muted-foreground text-xs flex-1 truncate">
                  {item.description}
                </Text>
              </Button>
            ))}
          </View>
        ) : null}

        {/* Inline @File Mention Popover (`InlineMentionMenu.tsx` parity) */}
        {mentionMatches().length > 0 ? (
          <View
            testID="inline-mention-menu"
            class="p-1.5 rounded-lg bg-popover border border-border gap-0.5"
          >
            {mentionMatches().map((entry) => (
              <Button
                class="px-2.5 py-1.5 rounded-md hover:bg-row-hover flex-row items-center gap-2"
                onPress={() => applyMention(entry.name)}
              >
                <Icon name="fileCode" size={12} tone="muted" />
                <Text class="text-foreground text-xs font-mono truncate flex-1">
                  {entry.name}
                </Text>
              </Button>
            ))}
          </View>
        ) : null}

        {/* Unified COMPOSER_CARD */}
        <View class={COMPOSER_CARD}>
          <View class="px-3 pt-2.5 pb-1">
            <Input
              testID="composer-input"
              class="w-full bg-transparent text-foreground text-sm"
              style={{ minHeight: 40, maxHeight: 140 }}
              multiline
              submitBehavior="submit"
              placeholder={
                store.activeSession()
                  ? "Message Kax (Enter to send, / for commands, @ to mention files)..."
                  : "Select or start a chat to send messages..."
              }
              value={store.composerDraft()}
              onChange={(e) => store.composerDraft.set(e.value)}
              onSubmit={(e) => submitText(e.text)}
            />
          </View>

          <View class="px-2.5 py-1.5 border-t border-divider/60 flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1 flex-1">
              {store.activeSession() ? (
                <>
                  <Button
                    testID="composer-model-btn"
                    class="px-2 py-1 rounded-md hover:bg-row-hover flex-row items-center gap-1"
                    onPress={() => store.modelPickerOpen.update((v) => !v)}
                  >
                    <Text class="text-muted-foreground text-xs">
                      {store.activeSession()?.model || store.activeSession()?.vendor || "default"}
                    </Text>
                  </Button>

                  <Button
                    testID="composer-permission-btn"
                    class="px-2 py-1 rounded-md hover:bg-row-hover flex-row items-center gap-1"
                    onPress={() =>
                      store.setSessionPermissionMode(
                        nextPermissionMode(store.activeSession()?.permissionMode),
                      )
                    }
                  >
                    <Icon name="shield" size={12} tone="muted" />
                    <Text class="text-muted-foreground text-xs">
                      {store.activeSession()?.permissionMode || "ask"}
                    </Text>
                  </Button>
                </>
              ) : null}

              <Button
                class="px-1.5 py-1 rounded-md hover:bg-row-hover"
                onPress={() => store.composerDraft.set("/")}
              >
                <Text class="text-muted-foreground text-xs font-mono">/</Text>
              </Button>
              <Button
                class="px-1.5 py-1 rounded-md hover:bg-row-hover"
                onPress={() => store.composerDraft.update((v) => `${v}@`)}
              >
                <Text class="text-muted-foreground text-xs font-mono">@</Text>
              </Button>
            </View>

            <View class="flex-row items-center gap-2">
              {/* Compact ContextMeter pill */}
              {entryCount() > 0 ? (
                <Text class="text-muted-foreground text-[11px] font-mono">
                  {`${entryCount()} events`}
                </Text>
              ) : null}

              <Button
                testID="send-btn"
                class="px-3 py-1.5 rounded-lg bg-primary hover:bg-primary/90 flex-row items-center gap-1.5 disabled:opacity-40"
                disabled={!store.activeSession() || !store.composerDraft().trim() || store.sending()}
                onPress={() => submitText()}
              >
                <Icon name="send" size={13} tone="primaryFg" />
                <Text class="text-primary-foreground text-xs font-semibold">Send</Text>
              </Button>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}
