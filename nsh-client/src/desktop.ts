import { cleanup, effect, keymap, Notifications } from "nsh";
import { shortcut, workspaceShortcutsBlocked } from "./keybindings";
import { currentWindow, Menu, Window, type MenuItem } from "nsh/desktop";
import type { KaxStore } from "./store";

import { shouldNotify } from "./notifications";

/**
 * Registers Phase 5 native desktop integrations inside `KaxApp`:
 * - Native OS application menu & keyboard shortcuts (`Menu.setApplicationMenu`)
 * - Session notifications + dock/taskbar badge (`Notifications`)
 * - Click-to-focus notification deep linking (`Notifications.on("press", ...)`)
 */
export function setupDesktopIntegration(store: KaxStore) {
  const history:string[]=[];
  let at=-1;
  let scope="";
  effect(()=>{
    const owner=JSON.stringify([store.shared.selected(),store.relayAccountId(),store.relayUrl(),store.daemonUrl()]);
    if (owner!==scope) {scope=owner;history.length=0;at=-1;}
    const s=store.activeSession();
    if (!s || store.draftMode() || store.activeWorkspacePage()) return;
    const key=JSON.stringify([s.origin,s.machineId,s.sessionId]);
    if (history[at]===key) return;
    history.splice(at+1,history.length,key);
    if (history.length>100) history.shift();
    at=history.length-1;
  });
  function navigate(delta:number) {
    const start=delta<0 && store.activeWorkspacePage()?at:at+delta;
    for(let i=start;i>=0 && i<history.length;i+=delta) {
      const s=store.listed().find(row=>JSON.stringify([row.origin,row.machineId,row.sessionId])===history[i]);
      if (!s) continue;
      at=i;
      store.selectSession(s.sessionId);
      return;
    }
  }
  effect(()=>{
    if (workspaceShortcutsBlocked(store)) return;
    const settings=store.settings();
    // Navigation and column controls work from the composer. A terminal still owns its keys.
    const release=keymap.bind({
      [shortcut(settings,"navBack")]:()=>navigate(-1),
      [shortcut(settings,"navForward")]:()=>navigate(1),
      [shortcut(settings,"openSearch")]:()=>store.openWorkspacePage("search"),
      [shortcut(settings,"toggleSidebar")]:()=>store.toggleSidebar(),
    },{when:"always"});
    const releaseClose=keymap.bind(shortcut(settings,"closeSession"),()=>{
      if (!store.activeSession() || store.draftMode() || store.activeWorkspacePage()) return;
      store.openWorkspacePage("home");
    },{when:"notEditing"});
    return ()=>{release();releaseClose();};
  });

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
            onSelect: () => store.openWorkspacePage("search"),
          },
          {
            label: "Toggle Sidebar",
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
            label: "Projects",
            onSelect: () => store.openWorkspacePage("projects"),
          },
          {
            label: "Archived",
            onSelect: () => store.openWorkspacePage("archived"),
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
      if (store.setupOpen()) {
        for (const item of menuItems) {
          if ("submenu" in item) for (const entry of item.submenu ?? []) {
            if (entry && "onSelect" in entry) entry.disabled=true;
          }
        }
      }
      Menu.setApplicationMenu(menuItems);
    } catch {
      // Headless / non-desktop runtime
    }
  });

  // Read focus at delivery time, including the first event after startup.
  try {
    const main=currentWindow()??Window.get("main");
    const stop=Notifications.on("press",({id})=>store.alerts.press(id));
    store.alerts.connect({
      canShow:background=>shouldNotify(background,main?.state()),
      async show({id,title,body}) {await Notifications.show({id,title,body});},
      close(id){void Notifications.close(id).catch(()=>{});},
      focus(){main?.focus();},
    });
    cleanup(()=>{stop();store.alerts.dispose();});
  } catch {
    // No desktop notification service in a headless runtime.
  }

  // Serialize badge writes so a delayed old count cannot overwrite a clear.
  let badge=Promise.resolve();
  effect(()=>{
    const count=store.inbox.count();
    badge=badge.then(async()=>{await Notifications.setBadge(count);}).catch(()=>{});
  });
}
