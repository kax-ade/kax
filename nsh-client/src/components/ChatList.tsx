import { signal, Text, View } from "nsh";
import { Button, Menu, MenuItem, MenuSeparator, Tooltip } from "nsh/base";
import type { KaxStore } from "../store";
import { projectRoot, registeredProject } from "../projects";
import type { SessionSummary } from "../types";
import { Icon } from "../ui/icons";
import { ProviderIcon, providerLabel } from "../ui/ProviderIcon";
import {
  formatRelativeTime,
  ICON_BTN_24,
  MENU_ITEM_CLASS,
  MENU_POPUP_CLASS,
  MENU_SEP_CLASS,
  TOOLTIP_CLASS,
} from "../ui/tokens";
import { basenameOf } from "../workspace";

export function sessionDisplayTitle(session: SessionSummary): string {
  return session.title || session.name || session.sessionId.slice(0, 12);
}

function statusDotClass(session: SessionSummary, pendingApprovals: number): string {
  if (pendingApprovals > 0) return "bg-warn";
  const st = (session.state || session.status || "").toLowerCase();
  if (st.includes("wait") || st.includes("approval")) return "bg-warn";
  if (st.includes("run") || st.includes("busy") || st.includes("active") || st.includes("stream")) {
    return "bg-ok";
  }
  if (st.includes("err") || st.includes("fail")) return "bg-destructive";
  return "bg-muted-foreground/50";
}

function pinKey(session: SessionSummary) {
  return JSON.stringify([session.machineId, session.sessionId]);
}

interface ProjectGroup {
  key: string;
  id: string;
  label: string;
  cwd: string;
  sessions: SessionSummary[];
}

const PAGE_SIZE = 10;

/**
 * True single-line session row mirrored 1:1 from `packages/client/src/components/ChatList.tsx`:
 * `[status dot 8px] [title truncate flex-1] [mention/approval badge?] [relative time]`
 * Pin and Archive occupy the time slot on hover and remain accessible in the menu.
 */
export function SessionRow(props: {
  store: KaxStore;
  session: SessionSummary;
  archived?: boolean;
  showFolder?: boolean;
}) {
  const { store, session, archived = false, showFolder = false } = props;
  const selected = () =>
    !store.draftMode() &&
    store.activeWorkspacePage() === null &&
    store.selectedSessionId() === session.sessionId;
  const pendingCount = () => store.transcripts()[session.sessionId]?.approvals.length ?? 0;
  const relTime = formatRelativeTime(session.modifiedAt || session.startedAt);
  const menuOpen = signal(false);
  const key = pinKey(session);
  const pinned = () => store.settings().pinnedSessions.includes(key);
  const togglePin = () => {
    const keys = store.settings().pinnedSessions;
    store.updateSettings({ pinnedSessions: pinned() ? keys.filter(k => k !== key) : [...keys, key] });
  };
  const archive = () => archived ? store.unarchiveSession(session.sessionId) : store.archiveSession(session.sessionId);
  const actionClass = "absolute pointer-events-none group-hover:pointer-events-auto group-focus-within:pointer-events-auto w-6 h-6 rounded-md items-center justify-center hover:bg-accent opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100";
  const machine = () => store.machineDisplayName(session.machineId, session.origin);

  return (
    <View
      class={
        selected()
          ? "group relative rounded-md bg-row-selected flex-row items-center pr-1"
          : "group relative rounded-md hover:bg-row-hover flex-row items-center pr-1"
      }
    >
      <Button
        testID={`session-row-${session.sessionId}`}
        class="flex-1 flex-row items-center gap-2 py-1.5 pl-2 pr-1"
        tooltip={
          <Tooltip delay={0} placement="right" align="start" offset={8} disabled={menuOpen()} class="w-64 rounded-md border border-border bg-popover shadow-md p-3 gap-1.5">
            <View selectable class="gap-1.5">
              <View class="flex-row items-start gap-2">
                <Text class="text-sm font-medium flex-1 max-h-[60px] overflow-hidden text-popover-foreground">{sessionDisplayTitle(session)}</Text>
                <Text class="text-muted-foreground text-[11px]">{relTime}</Text>
              </View>
              <View class="flex-row items-center gap-2">
                <ProviderIcon vendor={session.vendor} />
                <Text class="text-xs text-muted-foreground shrink truncate">{[providerLabel(session.vendor), session.model].filter(Boolean).join(" · ")}</Text>
              </View>
              <View class="flex-row items-center gap-2">
                <Icon name="monitor" size={14} />
                <Text class="text-xs text-muted-foreground shrink truncate">{machine()}</Text>
              </View>
              <View class="flex-row items-center gap-2">
                <Icon name="folder" size={14} />
                <Text class="text-xs text-muted-foreground shrink truncate">{session.cwd}</Text>
              </View>
            </View>
          </Tooltip>
        }
        onPress={() => store.selectSession(session.sessionId)}
      >
        <View class="relative w-3.5 h-3.5 items-center justify-center">
          <View testID={`session-status-${session.sessionId}`} class={`w-1.5 h-1.5 rounded-full group-hover:opacity-0 ${statusDotClass(session, pendingCount())}`} />
          <View testID={`session-provider-${session.sessionId}`} class="absolute inset-0 opacity-0 group-hover:opacity-100">
            <ProviderIcon vendor={session.vendor} working={!!store.transcripts()[session.sessionId]?.activity} />
          </View>
        </View>
        <Text class="text-foreground text-xs font-normal flex-1 truncate">
          {showFolder && session.cwd
            ? `${sessionDisplayTitle(session)} · ${basenameOf(session.cwd)}`
            : sessionDisplayTitle(session)}
        </Text>
        {pendingCount() > 0 ? (
          <View class="px-1.5 py-0.5 rounded-full bg-warn/20">
            <Text class="text-warn text-[10px] font-semibold">
              {`${pendingCount()}`}
            </Text>
          </View>
        ) : null}
        <Text testID={`session-time-${session.sessionId}`} class={`text-muted-foreground text-[11px] min-w-12 text-right group-hover:opacity-0 group-focus-within:opacity-0 ${menuOpen() ? "opacity-0" : ""}`}>{relTime}</Text>
      </Button>

      {!archived ? <Button testID={`session-pin-${session.sessionId}`} class={`${actionClass} right-14`}
        accessibilityLabel={pinned() ? "Unpin session" : "Pin session"}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{pinned() ? "Unpin session" : "Pin session"}</Text></Tooltip>}
        onPress={togglePin}>
        <Icon name={pinned() ? "pinOff" : "pin"} size={12} />
      </Button> : null}
      <Button testID={`session-archive-${session.sessionId}`} class={`${actionClass} right-[30px]`}
        accessibilityLabel={archived ? "Restore chat" : "Archive"}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{archived ? "Restore chat" : "Archive"}</Text></Tooltip>}
        onPress={archive}>
        <Icon name={archived ? "refresh" : "archive"} size={12} />
      </Button>
      <Menu
        onOpenChange={(event) => menuOpen.set(event.open)}
        placement="bottom"
        align="end"
        offset={4}
        popupClass={`w-44 ${MENU_POPUP_CLASS}`}
        trigger={
          <Button
            testID={`session-menu-${session.sessionId}`}
            accessibilityLabel="Session actions"
            class={`w-6 h-6 rounded-md items-center justify-center group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 hover:bg-accent ${menuOpen() ? "bg-accent" : "opacity-0"}`}
          >
            <Icon name="moreHorizontal" size={13} tone="muted" />
          </Button>
        }
      >
        {!archived ? <MenuItem testID={`session-menu-pin-${session.sessionId}`} class={MENU_ITEM_CLASS} onSelect={togglePin}>
          <Icon name={pinned() ? "pinOff" : "pin"} size={13} />
          <Text class="text-xs text-popover-foreground">{pinned() ? "Unpin session" : "Pin session"}</Text>
        </MenuItem> : null}
        <MenuItem
          testID={
            archived
              ? `unarchive-session-${session.sessionId}`
              : `archive-session-${session.sessionId}`
          }
          class={MENU_ITEM_CLASS}
          onSelect={archive}
        >
          <Icon name={archived ? "refresh" : "archive"} size={13} tone="muted" />
          <Text class="text-popover-foreground text-xs">
            {archived ? "Restore chat" : "Archive"}
          </Text>
        </MenuItem>
        {session.cwd ? (
          <>
            <MenuSeparator class={MENU_SEP_CLASS} />
            <MenuItem
              class={MENU_ITEM_CLASS}
              onSelect={() => store.openNewChatDraft(session.cwd, session.machineId)}
            >
              <Icon name="squarePen" size={13} tone="muted" />
              <Text class="text-popover-foreground text-xs">New chat in folder</Text>
            </MenuItem>
          </>
        ) : null}
      </Menu>
    </View>
  );
}

/**
 * Project/folder-grouped session tree matching `ChatList.tsx` + `SessionGroup.tsx`:
 * - Groups by canonical `projectId` or normalized `cwd` (never merges colliding basenames)
 * - Collapsible group header with folder icon, bold title, count, and `+` New chat in folder action
 */
export function ChatList(props: { store: KaxStore }) {
  const { store } = props;
  const collapsed = signal<Record<string, boolean>>({});

  const isPinned = (s: SessionSummary) => store.settings().pinnedSessions.includes(pinKey(s));
  const batches = signal<Record<string, number>>({});
  const pinned = () => store.filteredSessions().filter(s => isPinned(s) && registeredProject(s, store.projects()));
  const groups = (): ProjectGroup[] => {
    const map = new Map<string, ProjectGroup>();
    // Seed registered projects first so empty projects still appear like Tauri
    for (const proj of store.projects()) {
      if (projectRoot(proj, store.projects()) !== proj) continue;
      const pid = proj.projectId || proj.id || "";
      const root = proj.path || proj.repoRoot || "";
      if (!pid && !root) continue;
      const key = JSON.stringify([proj.machineId, pid || root]);
      if (!map.has(key)) {
        map.set(key, {
          key,
          id: pid || root,
          label: proj.name || basenameOf(root) || "Project",
          cwd: root,
          sessions: [],
        });
      }
    }
    for (const s of store.filteredSessions()) {
      if (isPinned(s)) continue;
      const project = registeredProject(s, store.projects());
      if (!project) continue;
      const key = JSON.stringify([project.machineId, project.projectId || project.id || project.path || project.repoRoot]);
      map.get(key)?.sessions.push(s);
    }
    return [...map.values()];
  };

  return (
    <View class="gap-1">
      {pinned().length ? (
        <View class="mb-1">
          <View class="flex-row items-center gap-1.5 px-2 py-1">
            <Icon name="pin" size={12} />
            <Text class="text-muted-foreground text-[11px] font-medium">SESSIONS</Text>
          </View>
          {pinned().map(session => <SessionRow store={store} session={session} />)}
        </View>
      ) : null}
      {groups().length === 0 && !pinned().length ? (
        <View class="px-2 py-4 gap-1">
          <Text class="text-muted-foreground text-xs">
            {store.connectionState() === "connected" || store.relayState() === "connected"
              ? "No projects yet. Press + above to add one."
              : "Connect to the local engine to view projects and chats."}
          </Text>
        </View>
      ) : (
        groups().map((group) => {
          const isCollapsed = () => collapsed()[group.key] === true;
          const shown = () => (batches()[group.key] ?? 1) * PAGE_SIZE;
          const remaining = () => group.sessions.length - shown();
          const more = () => remaining() === 1 ? "1 more chat" : `${remaining()} more chats`;
          const folders = [...new Set([group.cwd, ...store.projects()
            .filter(p => p.parentProjectId === group.id).map(p => p.path)].filter(Boolean))];
          return (
            <View>
              <View class="group px-2 py-1 flex-row items-center gap-1">
                <Button
                  testID={`project-header-${group.key}`}
                  tooltip={
                    <Tooltip placement="right" align="start" offset={8} class="w-72 rounded-md border border-border bg-popover shadow-md">
                      <View selectable class="gap-1.5 py-2 px-3">
                        <View class="flex-row items-center gap-2">
                          <Icon name="folder" size={14} />
                          <Text class="text-sm font-medium text-popover-foreground flex-1">{group.label}</Text>
                        </View>
                        <Text class="text-xs text-muted-foreground">{`${group.sessions.length} session${group.sessions.length === 1 ? "" : "s"}`}</Text>
                        {folders.map(folder => (
                          <View class="border-t border-border pt-1.5 flex-row items-center gap-2">
                            <Icon name="folderOpen" size={14} />
                            <Text class="text-muted-foreground text-xs flex-1">{folder}</Text>
                          </View>
                        ))}
                      </View>
                    </Tooltip>
                  }
                  class="h-6 flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md hover:bg-row-hover"
                  onPress={() =>
                    collapsed.update((prev) => ({ ...prev, [group.key]: !prev[group.key] }))
                  }
                >
                  <Icon
                    name="folder"
                    size={12}
                    tone="muted"
                  />
                  <Text class="text-muted-foreground text-xs font-bold truncate min-w-0 shrink">
                    {group.label}
                  </Text>
                  {group.sessions.length > 0 ? (
                    <Text class="text-muted-foreground text-[11px]">
                      {`${group.sessions.length}`}
                    </Text>
                  ) : null}
                </Button>
                <Button
                  testID={`group-new-chat-${group.key}`}
                  accessibilityLabel={`New chat in ${group.label}`}
                  class={`${ICON_BTN_24} opacity-0 group-hover:opacity-100 focus:opacity-100`}
                  onPress={() => store.openNewChatDraft(group.cwd || undefined)}
                >
                  <Icon name="plus" size={13} tone="muted" />
                </Button>
              </View>

              {!isCollapsed()
                ? group.sessions.slice(0, shown()).map((session) => (
                    <SessionRow store={store} session={session} />
                  ))
                : null}
              {!isCollapsed() && remaining() > 0 ? (
                <Button testID={`more-chats-${group.id}`} accessibilityLabel={`Show ${more()} in ${group.label}`}
                  class="group h-7 flex-row items-center pl-[30px] pr-2 rounded-md hover:bg-accent"
                  onPress={() => batches.update(prev => ({ ...prev, [group.key]: (prev[group.key] ?? 1) + 1 }))}>
                  <View class="relative flex-1 justify-center">
                    <View class="absolute opacity-60 group-hover:opacity-0 group-focus-visible:opacity-0">
                      <Icon name="moreHorizontal" size={18} tone="muted" />
                    </View>
                    <Text class="text-xs text-muted-foreground opacity-0 group-hover:opacity-60 group-focus-visible:opacity-60">{more()}</Text>
                  </View>
                </Button>
              ) : null}
            </View>
          );
        })
      )}
    </View>
  );
}
