import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxStore } from "../../store";
import type { WorkspacePageId } from "../../types";
import { Icon } from "../../ui/icons";
import { ICON_BTN_24 } from "../../ui/tokens";
import { ArchivedPage } from "./ArchivedPage";
import { LocalHomePage } from "./LocalHomePage";
import { PluginStorePage } from "./PluginStorePage";
import { ProjectsPage } from "./ProjectsPage";
import { SearchPage } from "./SearchPage";

const PAGE_LABELS: Record<WorkspacePageId, string> = {
  home: "Home",
  search: "Search",
  projects: "Projects",
  archived: "Archived",
  plugins: "Plugins",
};

/**
 * Mirrors `packages/client/src/components/workspacePages/WorkspacePageHost.tsx`:
 * Renders a workspace page over the editor area with a 40px top header strip and
 * right-aligned `×` close button, closing automatically when the active session changes.
 */
export function WorkspacePageHost(props: { store: KaxStore }) {
  const { store } = props;
  const page = store.activeWorkspacePage();
  if (!page) return null;

  return (
    <View
      testID={`workspace-page-${page}`}
      class="flex-1 bg-background rounded-lg border border-border flex-col overflow-hidden"
    >
      {/* 40px header matching SessionHeader & ReferenceColumn tab bar */}
      <View class="h-10 px-3 border-b border-divider bg-card flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2">
          {store.sidebarHidden() ? (
            <Button
              testID="page-restore-sidebar-btn"
              class={ICON_BTN_24}
              onPress={() => store.toggleSidebar()}
            >
              <Icon name="panelLeft" size={14} tone="muted" />
            </Button>
          ) : null}
          <Text class="text-foreground text-sm font-medium">{PAGE_LABELS[page]}</Text>
        </View>
        <Button
          testID="workspace-page-close-btn"
          class={ICON_BTN_24}
          onPress={() => store.closeWorkspacePage()}
        >
          <Icon name="x" size={14} tone="muted" />
        </Button>
      </View>

      <View class="flex-1">
        {page === "home" ? (
          <LocalHomePage store={store} />
        ) : page === "search" ? (
          <SearchPage store={store} />
        ) : page === "projects" ? (
          <ProjectsPage store={store} />
        ) : page === "archived" ? (
          <ArchivedPage store={store} />
        ) : (
          <PluginStorePage store={store} />
        )}
      </View>
    </View>
  );
}
