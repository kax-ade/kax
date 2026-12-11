import { Scroll, Text, View } from "nsh";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { EYEBROW, PAGE_TITLE } from "../../ui/tokens";
import { SessionRow } from "../ChatList";

/**
 * Mirrors `packages/client/src/components/workspacePages/ArchivedPage.tsx`:
 * Flat list of archived/completed sessions newest-first, rendered with the exact
 * same `SessionRow` component as the sidebar chat list.
 */
export function ArchivedPage(props: { store: KaxStore }) {
  const { store } = props;

  return (
    <Scroll class="flex-1 bg-background" contentClass="p-6 items-center">
      <View class="w-full max-w-3xl gap-4">
        <View class="gap-1">
          <View class="flex-row items-baseline gap-2">
            <Text class={PAGE_TITLE}>Archived</Text>
            <Text class="text-muted-foreground text-xs">
              {store.machineDisplayName(store.activeMachineId(), store.activeOrigin())}
            </Text>
          </View>
          <Text class="text-muted-foreground text-xs">
            Archived conversations stay out of the main chat list. Open any row to view it, or press restore to bring it back.
          </Text>
        </View>

        {store.archivedSessions().length === 0 ? (
          <View class="p-6 rounded-lg bg-card border border-border items-center gap-1.5">
            <Icon name="archive" size={18} tone="muted" />
            <Text class="text-foreground text-sm font-medium">No archived conversations</Text>
            <Text class="text-muted-foreground text-xs">
              Archive completed chats from the sidebar to keep your active list focused.
            </Text>
          </View>
        ) : (
          <View class="gap-1">
            <Text class={EYEBROW}>{`${store.archivedSessions().length} archived`}</Text>
            <View class="p-1.5 rounded-lg bg-card border border-border gap-0.5">
              {store.archivedSessions().map((session) => (
                <SessionRow store={store} session={session} archived showFolder />
              ))}
            </View>
          </View>
        )}
      </View>
    </Scroll>
  );
}
