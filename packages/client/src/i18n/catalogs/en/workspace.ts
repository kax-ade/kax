/**
 * workspace strings. Key scheme: `workspace.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * # What is in here, and what deliberately is not
 *
 * The nav, the page chrome, and the two things the Members page says that no other surface does:
 * what a role may do, and which machines a person can reach. The *bodies* of the settings sections
 * (`components/workspace/GeneralSection.tsx` and its siblings) are hardcoded English and stay that
 * way for now -- they were never translated, and translating them is a job of its own rather than
 * a thing to bury inside a layout change.
 *
 * # The capability phrases are clauses, not a sentence
 *
 * `roles.*` are the individual things a role may do, joined by the page with a separator. Splitting
 * them is what lets a translator reorder them, and it is why there is no "can rename, invite and
 * manage members" key: that string would have to be rewritten in full every time the lattice grew
 * a capability, in every locale.
 */
export const workspace = {
  nav: {
    /** The `aria-label` of the nav region between the workspace title and the chat list. */
    regionAria: "workspace",
    search: "Search",
    plugins: "Plugin Store",
    settings: "Settings",
    members: "Members",
  },
  page: {
    searchTitle: "Search all chats",
    pluginsTitle: "Plugin Store",
    settingsTitle: "Workspace settings",
    membersTitle: "Members",
    /**
     * The `<` in the header names its destination, not the page it leaves.
     *
     * There is no `x` and no window to shut: dismissing a page puts the conversation back. Two
     * strings rather than one interpolated with the page's title, because the two backs land in
     * different places - see `WorkspacePageHost`'s `backOf`.
     */
    backAria: "back to the conversation",
    /** The one page reachable from another page goes up to it instead. */
    backToSettingsAria: "back to workspace settings",
  },
  pluginStore: {
    /** The page's own heading; the host chrome above it already says "Plugin Store". */
    title: "Plugins",
    lead: "Extend CADRE on {{machine}} with editors, widgets and services.",
    searchPlaceholder: "Search plugins",
    /** The strip of tiles for what is turned on, named for the machine because that is where "installed" holds. */
    installedSection: "Installed on {{machine}}",
    installedCount_one: "{{count}} plugin",
    installedCount_other: "{{count}} plugins",
    installedNone: "Nothing installed yet. Pick a plugin below to get started.",
    installedTileAria: "{{plugin}}, installed. View details",
    filterAria: "Filter by contribution type",
    filterAll: "All",
    catalogSection: "Official plugins",
    catalogCount_one: "{{count}} available",
    catalogCount_other: "{{count}} available",
    noMatches: "No plugins match “{{query}}”.",
    noMatchesKind: "No plugins of this type.",
    clearFilters: "Clear search and filters",
    permissionsNone: "This plugin asks for no permissions.",
    localOnlyTitle: "Plugin Store is only available locally",
    localOnlyBody: "Switch to Local to install or manage plugins.",
    switchToLocal: "Switch to Local",
    switchFailed: "Could not switch to Local: {{message}}",
    noLocalMachine: "CADRE could not identify a local machine for plugins.",
    loading: "Loading plugins…",
    loadFailed: "Plugins could not be loaded: {{message}}",
    retry: "Try again",
    empty: "This build includes no plugins.",
    offline: "{{machine}} is offline. Installed plugins are visible, but cannot be changed.",
    official: "Official",
    installed: "Installed",
    unavailable: "Unavailable",
    offlineBadge: "Offline",
    // A plugin with a background service needs Node.js on the machine that runs it. Two strings:
    // the badge names the fact, the button names the fix.
    needsNode: "Requires Node.js — not found",
    needsNodeAria: "{{plugin}} requires Node.js, which was not found on this machine",
    setUpNode: "Set up Node…",
    setUpNodeAria: "open Settings to choose or download Node.js",
    version: "Version {{version}}",
    install: "Install",
    installAria: "Install {{plugin}}",
    installing: "Installing…",
    uninstall: "Uninstall",
    uninstallAria: "Uninstall {{plugin}}",
    uninstalling: "Uninstalling…",
    statusNotInstalled: "{{plugin}} is not installed",
    statusInstalled: "{{plugin}} installed",
    statusInstalling: "Installing {{plugin}}…",
    statusUninstalling: "Uninstalling {{plugin}}…",
    open: "Open",
    openAria: "Open {{plugin}}",
    details: "View details for {{plugin}}",
    permissions: "Permissions",
    contributions: "Contributions",
    permissionNetwork: "Network",
    permissionStorage: "Storage",
    kindEditor: "Editor",
    kindWidget: "Widget",
    kindTheme: "Theme",
    kindService: "Service",
    /** Beside a theme contribution in the drawer: make it this window's theme (and take its fonts). */
    applyTheme: "Apply",
    applyThemeAria: "Apply the {{theme}} theme",
    themeApplied: "Applied",
    openHint: "Open a chat on {{machine}} to use this plugin.",
    /** The settings form in the details drawer, drawn from the manifest's `settings`. */
    settings: "Settings",
    settingsLoading: "Reading settings…",
    settingsReadFailed: "Settings could not be read: {{message}}",
    settingsSave: "Save settings",
    settingsSaving: "Saving…",
    settingsSaved: "Settings saved.",
    settingsFailed: "Settings could not be saved: {{message}}",
    settingsReadOnly: "Only the machine's owner can change these settings.",
    secretSet: "Set. Leave blank to keep it.",
    secretUnset: "Not set.",
    secretClear: "Clear the saved value",
  },
  /**
   * The headings on the settings page, one per section.
   *
   * Here rather than left as the literals they were, because the page's *title* is translated and
   * the headings under it were not: a zh-CN reader got "工作区设置" over "General"/"Invite"/
   * "Connection"/"Machines", which reads as a half-finished page rather than as a deliberate line.
   * The section *bodies* are still hardcoded English (see this file's header) - a heading is one
   * word and a job of its own; translating the controls under it is not.
   */
  section: {
    general: "General",
    invite: "Invite",
    connection: "Connection",
    machines: "Machines",
  },
  members: {
    /** The heading over the roster. */
    title: "Members of {{workspace}}",
    /** Prefix on the line listing what this person's role may do. */
    can: "can",
    /** Prefix on the line listing the machines this person can reach. */
    machines: "machines",
    /** Some machine's access could not be read, and the reason is ownership rather than absence. */
    machinesUnknown_one:
      "Access on 1 machine you don't own isn't shown here — only a machine's owner may read who can reach it.",
    machinesUnknown_other:
      "Access on {{count}} machines you don't own isn't shown here — only a machine's owner may read who can reach it.",
    /** Not a permission claim: the read failed, which is a different thing from "no access". */
    machinesUnreadable_one:
      "1 machine couldn't be read just now, so access on it isn't shown.",
    machinesUnreadable_other:
      "{{count}} machines couldn't be read just now, so access on them isn't shown.",
    /** A person the relay says reaches none of the machines whose permissions we could read. */
    machinesNone: "none of the machines you own",
  },
  roles: {
    everything: "everything in this workspace",
    rename: "rename the workspace",
    invite: "invite people",
    manageMembers: "manage members",
    startSessions: "start and join sessions",
    readOnly: "read sessions, and nothing else",
  },
};
