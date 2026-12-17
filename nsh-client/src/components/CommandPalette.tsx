import { shortcut } from "../keybindings";
import { computed, Text, View } from "nsh";
import { Command, Dialog, type CommandEntry, type CommandGroup, type CommandItem } from "nsh/base";
import type { KaxStore } from "../store";
import { isMarkdown } from "../workspace";

/**
 * Phase 5 Command Palette (`Mod+K`), powered natively by `nsh/base` `<Command>`
 * inside `<Dialog>`. Searches workspace actions, open sessions, open reference
 * tabs, and sidebar sections with native virtualized filtering.
 */
export function CommandPalette(props: { store: KaxStore }) {
  const { store } = props;

  const items = computed<CommandItem[]>(() => {
    const connected =
      store.connectionState() === "connected" || store.relayState() === "connected";
    const activeTab = store.activeReferenceTab();
    const canSave = activeTab?.kind === "file" && !activeTab.isBinary;
    const theme = store.settings().theme;

    const list: CommandItem[] = [
      ...(isMarkdown(activeTab)?[
        {id:"markdown:source",label:"Markdown: Open Source",group:"Actions"},
        {id:"markdown:preview",label:"Markdown: Open Preview",group:"Actions"},
        {id:"markdown:sideBySide",label:"Markdown: Open Preview to the Side",group:"Actions"},
      ]:[]),
      {
        id: "action:new-chat",
        label: "New Chat",
        keywords: ["spawn", "session", "agent", "claude", "codex", "gemini"],
        group: "Actions",
        shortcut: "mod+n",
        disabled: !connected,
      },
      {
        id: "action:open-terminal",
        label: "Open Live Terminal",
        keywords: ["shell", "pty", "console", "bash", "powershell"],
        group: "Actions",
        shortcut: "mod+j",
        disabled: !connected,
      },
      {
        id: "action:open-mcp",
        label: "Show the MCP servers",
        keywords: ["mcp", "tools", "servers"],
        group: "Actions",
      },
      {
        id: "action:open-diff",
        label: "Open Git Diff",
        keywords: ["changes", "vcs", "patch", "review"],
        group: "Actions",
        shortcut: "mod+g",
      },
      {
        id: "action:split-reference",
        label: "Split Reference Pane",
        keywords: ["column", "side", "pane", "editor"],
        group: "Actions",
        shortcut: "mod+\\",
      },
      {
        id: "action:save-file",
        label: "Save Active File",
        keywords: ["write", "editor", "cdr1"],
        group: "Actions",
        shortcut: "mod+s",
        disabled: !canSave,
      },
      {
        id: "action:refresh",
        label: "Refresh Connections & Sessions",
        keywords: ["reload", "sync", "daemon", "relay"],
        group: "Actions",
        shortcut: "mod+r",
      },
      {
        id: "action:cycle-theme",
        label: `Switch Theme (Current: ${theme})`,
        keywords: ["dark", "light", "system", "appearance", "color"],
        group: "Actions",
      },
      {
        id: "action:settings",
        label: "Open App Settings",
        keywords: ["preferences", "font", "notifications", "updates", "theme"],
        group: "Actions",
        shortcut: "mod+,",
      },
      {
        id: "action:machine-settings",
        label: "Open Machine Settings",
        keywords: ["daemon", "engine", "providers", "permissions"],
        group: "Actions",
      },
      {
        id: "action:toggle-sidebar",
        label: "Toggle Sidebar",
        keywords: ["collapse", "hide", "show", "chats"],
        group: "Actions",
        shortcut: shortcut(store.settings(),"toggleSidebar"),
      },
      {
        id: "page:home",
        label: "Open Home Page",
        keywords: ["environment", "health", "check", "start"],
        group: "Pages",
      },
      {
        id: "page:search",
        label: "Search Conversations",
        keywords: ["find", "global", "filter", "history"],
        group: "Pages",
        shortcut: shortcut(store.settings(),"openSearch"),
      },
      {
        id: "page:projects",
        label: "Open Projects Page",
        keywords: ["repos", "folders", "worktrees"],
        group: "Pages",
      },
      {
        id: "page:archived",
        label: "Open Archived Conversations",
        keywords: ["done", "completed", "history"],
        group: "Pages",
      },
      {
        id: "action:plugins",
        label: "Open Plugins & Native Extensions",
        keywords: ["nshpkg", "extensions", "providers", "kaxd", "store"],
        group: "Pages",
        shortcut: "mod+shift+p",
      },
      {
        id: "nav:sessions",
        label: "Show Chats Sidebar",
        keywords: ["sessions", "list"],
        group: "Navigation",
        shortcut: "mod+1",
      },
      {
        id: "nav:files",
        label: "Show Files Sidebar",
        keywords: ["explorer", "directory", "browse"],
        group: "Navigation",
        shortcut: "mod+2",
      },
      {
        id: "nav:git",
        label: "Show Git Sidebar",
        keywords: ["vcs", "status", "diff"],
        group: "Navigation",
        shortcut: "mod+3",
      },
    ];
    if (store.settings().remoteFeaturesExperiment) {
      list.push({
        id: "nav:fleet",
        label: "Show Multi-Machine Fleet Sidebar",
        keywords: ["relay", "remote", "machines", "e2e"],
        group: "Navigation",
        shortcut: "mod+4",
      });
    }

    for (const sess of store.listed()) {
      const title = sess.title || sess.name || sess.sessionId.slice(0, 12);
      const machine = store.machineDisplayName(sess.machineId, sess.origin);
      list.push({
        id: `session:${sess.sessionId}`,
        label: `${title} (${sess.vendor} · ${machine})`,
        keywords: [sess.vendor, sess.cwd, sess.sessionId, machine],
        group: "Sessions",
        checked: store.selectedSessionId() === sess.sessionId,
      });
    }

    for (const tab of store.referenceState().tabs) {
      list.push({
        id: `ref:${tab.id}`,
        label: `Reference: ${tab.title}`,
        keywords: [tab.kind, tab.title],
        group: "Open References",
        checked: store.activeReferenceTab()?.id === tab.id,
      });
    }

    return list;
  });

  function executeCommand(id: string) {
    store.commandPaletteOpen.set(false);
    if (id.startsWith("session:")) {
      store.selectSession(id.slice("session:".length));
      return;
    }
    if (id.startsWith("ref:")) {
      store.selectReferenceTab(id.slice("ref:".length));
      return;
    }
    switch (id) {
      case "markdown:source":
      case "markdown:preview":
      case "markdown:sideBySide":
        store.setMarkdownMode(id==="markdown:source"?"source":id==="markdown:preview"?"preview":"sideBySide");
        break;
      case "action:new-chat":
        store.openNewChatDraft();
        break;
      case "action:open-terminal":
        void store.openTerminalInReference();
        break;
      case "action:open-mcp":
        store.openMcp();
        break;
      case "action:open-diff":
        store.openDiffInReference(null);
        break;
      case "action:split-reference":
        store.openPreviewPlaceholder();
        break;
      case "action:save-file":
        void store.saveActiveFile();
        break;
      case "action:refresh":
        store.refresh();
        break;
      case "action:cycle-theme":
        store.cycleTheme();
        break;
      case "action:settings":
        store.openSettings("appearance");
        break;
      case "action:machine-settings":
        store.openMachineSettings(store.activeMachineId(), "general", store.activeOrigin());
        break;
      case "action:toggle-sidebar":
        store.toggleSidebar();
        break;
      case "page:home":
        store.openWorkspacePage("home");
        break;
      case "page:search":
        store.openWorkspacePage("search");
        break;
      case "page:projects":
        store.openWorkspacePage("projects");
        break;
      case "page:archived":
        store.openWorkspacePage("archived");
        break;
      case "action:plugins":
        store.openWorkspacePage("plugins");
        break;
      case "nav:sessions":
        store.sidebarTab.set("sessions");
        break;
      case "nav:files":
        store.sidebarTab.set("files");
        if (!store.currentDir() && store.activeCwd()) {
          void store.loadDirectory(store.activeCwd());
        }
        break;
      case "nav:git":
        store.sidebarTab.set("git");
        store.refreshGitStatus();
        break;
      case "nav:fleet":
        store.sidebarTab.set("fleet");
        store.reloadRelayAccounts();
        break;
      default:
        break;
    }
  }

  return (
    <Dialog
      testID="command-palette-dialog"
      open={store.commandPaletteOpen()}
      animation="fade"
      accessibilityLabel="Command Palette"
      backdropClass="bg-black/50"
      class="m-auto w-[560px] max-w-[90%] max-h-[90%] rounded-xl border border-border bg-card shadow-lg overflow-hidden"
      onOpenChange={(e) => store.commandPaletteOpen.set(e.open)}
    >
      <Command
        testID="command-palette-list"
        items={items()}
        placeholder="Type a command, chat, or open reference..."
        autoFocus
        accessibilityLabel="Command Palette"
        searchBarClass="px-3 py-2.5 border-b border-border flex-row items-center gap-2 bg-card"
        searchClass="flex-1 text-foreground text-sm bg-transparent"
        listClass="max-h-[380px] py-1"
        groupClass="px-3 pt-2 pb-1 text-muted-foreground text-[11px] font-semibold"
        separatorClass="h-[1px] bg-border my-1"
        itemClass="mx-1.5 px-2.5 py-2 rounded-md flex-row items-center justify-between gap-2 focus:bg-primary/15 hover:bg-muted/70 disabled:opacity-40"
        renderGroup={(group: CommandGroup) => (
          <Text class="text-muted-foreground text-[11px] font-semibold">{group.heading}</Text>
        )}
        renderItem={(entry: CommandEntry) => (
          <View class="flex-1 flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2 flex-1">
              {entry.checked ? (
                <Text class="text-primary text-xs font-semibold">●</Text>
              ) : null}
              <Text class="text-foreground text-xs truncate flex-1">{entry.label}</Text>
            </View>
            {entry.shortcutLabel ? (
              <View class="px-1.5 py-0.5 rounded bg-muted">
                <Text class="text-muted-foreground text-[10px] font-mono">
                  {entry.shortcutLabel}
                </Text>
              </View>
            ) : null}
          </View>
        )}
        empty={
          <View class="py-8 items-center">
            <Text class="text-muted-foreground text-xs">No matching commands</Text>
          </View>
        }
        footer={
          <View class="px-3 py-1.5 border-t border-border bg-muted/30 flex-row items-center justify-between">
            <Text class="text-muted-foreground text-[11px]">
              ↑↓ Navigate · Enter Run · Esc Close
            </Text>
            <Text class="text-muted-foreground text-[11px]">
              {`${items().length} commands`}
            </Text>
          </View>
        }
        onSelect={(e) => executeCommand(e.id)}
        onCancel={() => store.commandPaletteOpen.set(false)}
      />
    </Dialog>
  );
}
