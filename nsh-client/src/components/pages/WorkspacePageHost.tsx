import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxStore } from "../../store";
import type { WorkspacePageId } from "../../types";
import { Icon } from "../../ui/icons";
import { ICON_BTN_24 } from "../../ui/tokens";
import { WindowControls } from "../chrome/WindowControls";
import { ArchivedPage } from "./ArchivedPage";
import { LocalHomePage } from "./LocalHomePage";
import { WorkspaceHomePage } from "./WorkspaceHomePage";
import { WorkspaceSettingsPage } from "./WorkspaceSettingsPage";
import { workspace } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { PluginStorePage } from "./PluginStorePage";
import { ProjectsPage } from "./ProjectsPage";
import { NewProjectPage, ImportProjectsPage } from "./NewProjectPage";
import { SearchPage } from "./SearchPage";

const PAGE_LABELS: Record<WorkspacePageId, string> = {
  home: workspace.page.homeTitle,
  workspaceSettings: workspace.page.settingsTitle,
  search: "Search",
  projects: "Projects",
  newProject: "New project",
  importProjects: "Import projects",
  archived: "Archived",
  plugins: "Plugins",
};

/**
 * Mirrors `packages/client/src/components/workspacePages/WorkspacePageHost.tsx`:
 * Floating `rounded-lg bg-card` page over the editor column with a 40px draggable
 * top strip, `×` page close button, and right-hand frameless `WindowControls`.
 */
export function WorkspacePageHost(props: { store: KaxStore }) {
  const { store } = props;
  const page = () => store.activeWorkspacePage();

  return (
    <View class="flex-1">
      {page() ? (
        <View
          testID={`workspace-page-${page()}`}
          class="flex-1 bg-card rounded-lg flex-col overflow-hidden"
        >
          {/* 40px draggable header matching SessionHeader & ReferenceColumn */}
          <View class="h-10 pl-3 border-b border-divider bg-card flex-row items-center gap-2">
            {store.sidebarHidden() ? (
              <Button
                testID="page-restore-sidebar-btn"
                class={ICON_BTN_24}
                onPress={() => store.toggleSidebar()}
              >
                <Icon name="panelLeft" size={15} tone="muted" />
              </Button>
            ) : null}
            <Text class="text-foreground text-sm font-medium">{page() === "home" && store.shared.selected()
              ? workspace.page.startTitle : PAGE_LABELS[page()!]}</Text>
            <View class="flex-1 h-full" desktop={{ windowDrag: true }} />
            {page() !== "home" || store.selectedSessionId() || store.draftMode() ? <View class="pr-2">
              <Button
                testID="workspace-page-close-btn"
                accessibilityLabel="Close page"
                class={ICON_BTN_24}
                onPress={() => store.closeWorkspacePage()}
              >
                <Icon name="x" size={14} tone="muted" />
              </Button>
            </View> : null}
            <WindowControls />
          </View>

          <View class="flex-1">
            {page() === "home" ? (
              store.shared.selected() ? <WorkspaceHomePage store={store}/> : <LocalHomePage store={store} />
            ) : page() === "workspaceSettings" ? (
              <WorkspaceSettingsPage store={store}/>
            ) : page() === "search" ? (
              <SearchPage store={store} />
            ) : page() === "newProject" ? (
              <NewProjectPage store={store} />
            ) : page() === "importProjects" ? (
              <ImportProjectsPage store={store} />
            ) : page() === "projects" ? (
              <ProjectsPage store={store} />
            ) : page() === "archived" ? (
              <ArchivedPage store={store} />
            ) : (
              <PluginStorePage store={store} />
            )}
          </View>
        </View>
      ) : null}
    </View>
  );
}
