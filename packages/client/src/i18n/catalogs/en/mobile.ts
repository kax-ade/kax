/**
 * mobile strings. Key scheme: `mobile.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * The phone shell (`src/mobile/`): a chat that fills the screen, and a drawer holding the
 * workspace, the machine and the chats on it.
 */
export const mobile = {
  shell: {
    openDrawer: "Open sidebar",
    closeDrawer: "Close sidebar",
    drawerAria: "Chats, machines and workspaces",
    newChat: "New chat",
    newChatOn: "New chat on {{machine}}",
    newChatUnavailable: "Pick a machine first",
    emptyTitle: "What should we work on?",
    emptyBody: "Pick a chat from the sidebar, or start a new one.",
    untitled: "New chat",
  },
  drawer: {
    workspace: "Workspace",
    machine: "Machine",
    chats: "Chats",
    noChats: "No chats on this machine yet.",
    noMachines: "No machines yet",
    notConnected: "Not connected",
    offline: "offline",
    local: "Local",
    settings: "Settings",
    signIn: "Sign in",
    approveSignIn: "Approve a sign-in",
    signOut: "Sign out of {{host}}",
    searchPlaceholder: "Search chats",
    showMore: "Show more",
  },
  install: {
    title: "Install Cadre",
    iosHint: "Tap Share, then Add to Home Screen.",
    androidHint: "Install the app for a full-screen chat.",
    install: "Install",
    dismiss: "Not now",
    failed: "Could not open the install prompt.",
  },
};
