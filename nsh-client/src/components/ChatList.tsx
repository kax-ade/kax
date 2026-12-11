import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxStore } from "../store";
import type { SessionSummary } from "../types";
import { Icon } from "../ui/icons";
import { formatRelativeTime, SECTION_LABEL } from "../ui/tokens";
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
  return "bg-muted-foreground/45";
}

function projectGroupLabel(session: SessionSummary, store: KaxStore): string {
  if (session.projectId) {
    const proj = store.projects().find((p) => (p.projectId || p.id) === session.projectId);
    if (proj?.name) return proj.name;
  }
  if (session.cwd) {
    return basenameOf(session.cwd);
  }
  return "General";
}

/**
 * Reusable single-line session row mirrored from `packages/client/src/components/ChatList.tsx`.
 * Rendered identically inside both `ChatList` and `ArchivedPage` (exact Tauri invariant).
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
          ? "px-2 py-1.5 rounded-md bg-row-selected flex-row items-center gap-1.5"
          : "px-2 py-1.5 rounded-md hover:bg-row-hover flex-row items-center gap-1.5"
      }
    >
      <Button
        testID={`session-row-${session.sessionId}`}
        class="flex-1 flex-col gap-0.5"
        onPress={() => store.selectSession(session.sessionId)}
      >
        <View class="flex-row items-center justify-between gap-1.5">
          <View class="flex-row items-center gap-1.5 flex-1">
            <View class={`w-2 h-2 rounded-full ${statusDotClass(session, pendingCount())}`} />
            <Text
              class={
                selected()
                  ? "text-foreground text-xs font-semibold flex-1 truncate"
                  : "text-foreground text-xs font-medium flex-1 truncate"
              }
            >
              {sessionDisplayTitle(session)}
            </Text>
          </View>
          {relTime ? (
            <Text class="text-muted-foreground text-[11px]">{relTime}</Text>
          ) : null}
        </View>

        <View class="flex-row items-center justify-between gap-1.5 pl-3.5">
          <Text class="text-muted-foreground text-[11px] truncate flex-1">
            {showFolder
              ? `${session.vendor} · ${session.cwd ? basenameOf(session.cwd) : store.machineDisplayName(session.machineId, session.origin)}`
              : session.origin === "relay"
                ? `${session.vendor} · ${store.machineDisplayName(session.machineId, "relay")}`
                : session.vendor}
          </Text>
          {pendingCount() > 0 ? (
            <View class="px-1.5 py-0.5 rounded bg-warn/15">
              <Text class="text-warn text-[11px] font-semibold">
                {`${pendingCount()}`}
              </Text>
            </View>
          ) : null}
        </View>
      </Button>

      <Button
        testID={
          archived
            ? `unarchive-session-${session.sessionId}`
            : `archive-session-${session.sessionId}`
        }
        class="w-6 h-6 rounded-md items-center justify-center hover:bg-accent"
        onPress={() => {
          if (archived) {
            store.unarchiveSession(session.sessionId);
          } else {
            store.archiveSession(session.sessionId);
          }
        }}
      >
        <Icon name={archived ? "refresh" : "archive"} size={12} tone="muted" />
      </Button>
    </View>
  );
}

/**
 * Project/folder-grouped session tree matching `ChatList.tsx` + `SessionGroup.tsx`.
 */
export function ChatList(props: { store: KaxStore }) {
  const { store } = props;

  const grouped = () => {
    const map = new Map<string, SessionSummary[]>();
    for (const s of store.filteredSessions()) {
      const key = projectGroupLabel(s, store);
      const list = map.get(key) ?? [];
      list.push(s);
      map.set(key, list);
    }
    return [...map.entries()];
  };

  if (store.filteredSessions().length === 0) {
    return (
      <View class="px-3 py-5 rounded-md bg-accent/40 items-center gap-1">
        <Text class="text-muted-foreground text-xs">
          {store.sessionSearch().trim()
            ? "No sessions match your filter"
            : store.connectionState() === "connected" || store.relayState() === "connected"
              ? "No active sessions yet"
              : "Connect local daemon or relay"}
        </Text>
      </View>
    );
  }

  return (
    <View class="gap-3">
      {grouped().map(([groupName, items]) => (
        <View class="gap-0.5">
          <View class="px-2 py-1 flex-row items-center justify-between">
            <Text class={SECTION_LABEL}>{groupName}</Text>
            <Text class="text-muted-foreground text-[11px]">{`${items.length}`}</Text>
          </View>
          {items.map((session) => (
            <SessionRow store={store} session={session} />
          ))}
        </View>
      ))}
    </View>
  );
}
