import { signal, Text, View } from "nsh";
import { Button, Menu, MenuItem, MenuSeparator } from "nsh/base";
import type { KaxStore } from "../store";
import type { SessionSummary } from "../types";
import { Icon } from "../ui/icons";
import {
  formatRelativeTime,
  ICON_BTN_24,
  MENU_ITEM_CLASS,
  MENU_POPUP_CLASS,
  MENU_SEP_CLASS,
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

interface ProjectGroup {
  key: string;
  label: string;
  cwd: string;
  sessions: SessionSummary[];
}

function canonicalGroupFor(session: SessionSummary, store: KaxStore): {
  key: string;
  label: string;
  cwd: string;
} {
  if (session.projectId) {
    const proj = store.projects().find((p) => (p.projectId || p.id) === session.projectId);
    if (proj) {
      return {
        key: `proj:${session.projectId}`,
        label: proj.name || basenameOf(proj.path || proj.repoRoot || session.cwd),
        cwd: proj.path || proj.repoRoot || session.cwd,
      };
    }
  }
  if (session.cwd) {
    const norm = session.cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    return {
      key: `cwd:${norm}`,
      label: basenameOf(session.cwd),
      cwd: session.cwd,
    };
  }
  return { key: "general", label: "General", cwd: "" };
}

/**
 * True single-line session row mirrored 1:1 from `packages/client/src/components/ChatList.tsx`:
 * `[status dot 8px] [title truncate flex-1] [mention/approval badge?] [relative time]`
 * Secondary actions (Archive / Unarchive) live inside a compact hover `...` menu rather than
 * adding a second row or an always-visible trailing icon.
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

  return (
    <View
      class={
        selected()
          ? "group rounded-md bg-row-selected flex-row items-center pr-1"
          : "group rounded-md hover:bg-row-hover flex-row items-center pr-1"
      }
    >
      <Button
        testID={`session-row-${session.sessionId}`}
        class="flex-1 flex-row items-center gap-2 py-1.5 pl-2 pr-1"
        onPress={() => store.selectSession(session.sessionId)}
      >
        <View class={`w-2 h-2 rounded-full ${statusDotClass(session, pendingCount())}`} />
        <Text
          class={
            selected()
              ? "text-foreground text-xs font-medium flex-1 truncate"
              : "text-foreground text-xs font-normal flex-1 truncate"
          }
        >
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
        {relTime ? (
          <Text class="text-muted-foreground text-[11px]">{relTime}</Text>
        ) : null}
      </Button>

      <Menu
        placement="bottom"
        align="end"
        offset={4}
        popupClass={`w-44 ${MENU_POPUP_CLASS}`}
        trigger={
          <Button
            testID={`session-menu-${session.sessionId}`}
            accessibilityLabel="Session actions"
            class="w-6 h-6 rounded-md items-center justify-center opacity-0 group-hover:opacity-100 hover:bg-accent"
          >
            <Icon name="moreHorizontal" size={13} tone="muted" />
          </Button>
        }
      >
        <MenuItem
          testID={
            archived
              ? `unarchive-session-${session.sessionId}`
              : `archive-session-${session.sessionId}`
          }
          class={MENU_ITEM_CLASS}
          onSelect={() => {
            if (archived) {
              store.unarchiveSession(session.sessionId);
            } else {
              store.archiveSession(session.sessionId);
            }
          }}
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

  const groups = (): ProjectGroup[] => {
    const map = new Map<string, ProjectGroup>();
    // Seed registered projects first so empty projects still appear like Tauri
    for (const proj of store.projects()) {
      const pid = proj.projectId || proj.id || "";
      const root = proj.path || proj.repoRoot || "";
      if (!pid && !root) continue;
      const key = pid ? `proj:${pid}` : `cwd:${root.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()}`;
      if (!map.has(key)) {
        map.set(key, {
          key,
          label: proj.name || basenameOf(root) || "Project",
          cwd: root,
          sessions: [],
        });
      }
    }
    for (const s of store.filteredSessions()) {
      const info = canonicalGroupFor(s, store);
      const existing = map.get(info.key);
      if (existing) {
        existing.sessions.push(s);
      } else {
        map.set(info.key, {
          key: info.key,
          label: info.label,
          cwd: info.cwd,
          sessions: [s],
        });
      }
    }
    return [...map.values()];
  };

  return (
    <View class="gap-2">
      {groups().length === 0 ? (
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
          return (
            <View class="gap-0.5">
              <View class="group px-1.5 py-1 flex-row items-center gap-1">
                <Button
                  class="flex-1 flex-row items-center gap-1.5 rounded-md px-1 py-0.5 hover:bg-row-hover"
                  onPress={() =>
                    collapsed.update((prev) => ({ ...prev, [group.key]: !prev[group.key] }))
                  }
                >
                  <Icon
                    name={isCollapsed() ? "chevronRight" : "chevronDown"}
                    size={12}
                    tone="muted"
                  />
                  <Text class="text-foreground text-xs font-semibold truncate flex-1">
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
                  class={ICON_BTN_24}
                  onPress={() => store.openNewChatDraft(group.cwd || undefined)}
                >
                  <Icon name="plus" size={13} tone="muted" />
                </Button>
              </View>

              {!isCollapsed()
                ? group.sessions.map((session) => (
                    <SessionRow store={store} session={session} />
                  ))
                : null}
            </View>
          );
        })
      )}
    </View>
  );
}
