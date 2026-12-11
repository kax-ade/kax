import { cleanup, effect, Notifications } from "nsh";
import { Menu, Window, type MenuItem } from "nsh/desktop";
import type { KaxStore } from "./store";

const APPROVAL_NOTIF_PREFIX = "approval:";

export function approvalNotificationId(sessionId: string, requestId: string): string {
  return `${APPROVAL_NOTIF_PREFIX}${sessionId}:${requestId}`;
}

export function parseApprovalNotificationSessionId(notificationId: string): string | null {
  if (!notificationId.startsWith(APPROVAL_NOTIF_PREFIX)) return null;
  const rest = notificationId.slice(APPROVAL_NOTIF_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  return rest.slice(0, sep);
}

/**
 * Registers Phase 5 native desktop integrations inside `KaxApp`:
 * - Native OS application menu & keyboard shortcuts (`Menu.setApplicationMenu`)
 * - OS approval notifications + dock/taskbar badge (`Notifications`)
 * - Click-to-focus notification deep linking (`Notifications.on("press", ...)`)
 */
export function setupDesktopIntegration(store: KaxStore) {
  const seenApprovals = new Set<string>();

  // 1. Native application menu & global window shortcuts
  effect(() => {
    const connected =
      store.connectionState() === "connected" || store.relayState() === "connected";
    const activeTab = store.activeReferenceTab();
    const canSave = activeTab?.kind === "file" && !activeTab.isBinary;
    const theme = store.settings().theme;

    const menuItems: MenuItem[] = [
      {
        label: "Kax",
        submenu: [
          { role: "about" },
          { type: "separator" },
          {
            label: "Command Palette...",
            shortcut: "mod+k",
            onSelect: () => store.commandPaletteOpen.set(true),
          },
          {
            label: "Settings...",
            shortcut: "mod+,",
            onSelect: () => store.openSettings("appearance"),
          },
          {
            label: "Machine Settings...",
            onSelect: () => store.openMachineSettings(store.activeMachineId(), "general"),
          },
          {
            label: "Plugins...",
            shortcut: "mod+shift+p",
            onSelect: () => store.openWorkspacePage("plugins"),
          },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "Workspace",
        submenu: [
          {
            label: "New Chat",
            shortcut: "mod+n",
            disabled: !connected,
            onSelect: () => store.openNewChatDraft(),
          },
          {
            label: "Search Conversations",
            shortcut: "mod+shift+f",
            onSelect: () => store.openWorkspacePage("search"),
          },
          {
            label: "Toggle Sidebar",
            shortcut: "mod+b",
            onSelect: () => store.toggleSidebar(),
          },
          {
            label: "Open Terminal",
            shortcut: "mod+j",
            disabled: !connected,
            onSelect: () => void store.openTerminalInReference(),
          },
          {
            label: "Open Git Diff",
            shortcut: "mod+g",
            onSelect: () => store.openDiffInReference(null),
          },
          {
            label: "Split Reference Pane",
            shortcut: "mod+\\",
            onSelect: () => store.openPreviewPlaceholder(),
          },
          { type: "separator" },
          {
            label: "Save Active File",
            shortcut: "mod+s",
            disabled: !canSave,
            onSelect: () => void store.saveActiveFile(),
          },
          {
            label: "Refresh Connections",
            shortcut: "mod+r",
            onSelect: () => store.refresh(),
          },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
      {
        label: "View",
        submenu: [
          {
            label: "Theme: System",
            checked: theme === "system",
            onSelect: () => store.updateSettings({ theme: "system" }),
          },
          {
            label: "Theme: Dark",
            checked: theme === "dark",
            onSelect: () => store.updateSettings({ theme: "dark" }),
          },
          {
            label: "Theme: Light",
            checked: theme === "light",
            onSelect: () => store.updateSettings({ theme: "light" }),
          },
          { type: "separator" },
          {
            label: "Chats Sidebar",
            shortcut: "mod+1",
            onSelect: () => store.sidebarTab.set("sessions"),
          },
          {
            label: "Files Sidebar",
            shortcut: "mod+2",
            onSelect: () => store.sidebarTab.set("files"),
          },
          {
            label: "Git Sidebar",
            shortcut: "mod+3",
            onSelect: () => {
              store.sidebarTab.set("git");
              store.refreshGitStatus();
            },
          },
          {
            label: "Fleet Sidebar",
            shortcut: "mod+4",
            onSelect: () => {
              store.sidebarTab.set("fleet");
              store.reloadRelayAccounts();
            },
          },
          { type: "separator" },
          { role: "toggleFullScreen" },
        ],
      },
      {
        label: "Window",
        submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "close" }],
      },
    ];

    try {
      Menu.setApplicationMenu(menuItems);
    } catch {
      // Headless / non-desktop runtime
    }
  });

  // 2. Notification press -> select the session awaiting approval and focus main window
  effect(() => {
    try {
      const stop = Notifications.on("press", ({ id }) => {
        const sessionId = parseApprovalNotificationSessionId(id);
        if (sessionId) {
          store.selectSession(sessionId);
        }
        try {
          Window.get("main")?.focus();
        } catch {
          // ignore
        }
      });
      cleanup(stop);
    } catch {
      // Notifications unavailable in headless test runner
    }
  });

  // 3. Approval notifications & Dock/Taskbar badge count
  effect(() => {
    const enabled = store.settings().notificationsEnabled;
    const allTranscripts = store.transcripts();
    const totalPending = store.totalPendingApprovals();

    try {
      void Notifications.setBadge(totalPending).catch(() => {});
    } catch {
      // ignore
    }

    const activeIds = new Set<string>();
    for (const [sessionId, state] of Object.entries(allTranscripts)) {
      for (const approval of state.approvals) {
        const notifId = approvalNotificationId(sessionId, approval.requestId);
        activeIds.add(notifId);
        if (!seenApprovals.has(notifId)) {
          seenApprovals.add(notifId);
          if (enabled) {
            try {
              void Notifications.show({
                id: notifId,
                title: `Approval Needed · ${approval.toolName}`,
                body: approval.summary || "An agent tool call is waiting for your approval.",
              }).catch(() => {});
            } catch {
              // ignore
            }
          }
        }
      }
    }

    // Clear dismissed notifications once resolved
    for (const oldId of [...seenApprovals]) {
      if (!activeIds.has(oldId)) {
        seenApprovals.delete(oldId);
        try {
          void Notifications.close(oldId).catch(() => {});
        } catch {
          // ignore
        }
      }
    }
  });
}
