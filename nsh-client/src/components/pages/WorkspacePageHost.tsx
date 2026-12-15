import { computed, effect, keymap, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import type { KaxStore } from "../../store";
import type { WorkspacePageId } from "../../types";
import { Icon } from "../../ui/icons";
import { ICON_BTN_24, SETTINGS_DIALOG_SIZE } from "../../ui/tokens";
import { DragSpacer, WindowControls } from "../chrome/WindowControls";
import { ArchivedPage } from "./ArchivedPage";
import { LocalHomePage } from "./LocalHomePage";
import { WorkspaceHomePage } from "./WorkspaceHomePage";
import { WorkspaceSettingsPage } from "./WorkspaceSettingsPage";
import { workspace } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { PluginStorePage } from "./PluginStorePage";
import { ProjectsPage } from "./ProjectsPage";
import { NewProjectPage, ImportProjectsPage, creationLabels } from "./NewProjectPage";
import { SearchPage } from "./SearchPage";

const PAGE_LABELS: Record<Exclude<WorkspacePageId,"newProject"|"importProjects">, string> = {
  home: workspace.page.homeTitle,
  projects: "Projects",
  archived: "Archived",
};

export function WorkspaceDialogHost(props:{store:KaxStore}) {
  const store=props.store;
  const route=store.workspaceDialog;
  const title=()=>route()==="search"?workspace.page.searchTitle:
    route()==="plugins"?workspace.page.pluginsTitle:workspace.page.settingsTitle;
  const close=store.closeWorkspaceDialog;
  effect(()=>{
    // Let the topmost native dialog handle Escape in the Store: its folder
    // chooser and install confirmation must dismiss before their parent.
    if (!route() || route()==="search" || route()==="plugins" || store.commandPaletteOpen() || store.settingsOpen() || store.machineSettingsTarget() ||
        store.projectDialog() || store.pluginsOpen()) return;
    return keymap.bind("escape",close,{when:"always",forFocus:true});
  });
  // The parent fragment can refresh as the daemon finishes connecting.
  // Keep the dialog and its input state alive for the lifetime of its route.
  const dialog=computed(()=>{
    if (!route()) return null;
    let focusSearch:(()=>void)|undefined;
    return <Dialog open accessibilityLabel={title()} backdropClass="bg-black/50"
    onOpen={()=>{if(route()==="search")focusSearch?.();}}
    class={(route()==="workspaceSettings"?SETTINGS_DIALOG_SIZE:"m-auto w-[960px] max-w-[92%] h-[680px] max-h-[85%]")+
      " bg-background rounded-xl overflow-hidden shadow-lg"}
    onOpenChange={e=>{if (!e.open) close();}}>
    <View class="flex-row items-center pl-4 pr-2 h-11">
      <Text class="flex-1 text-sm font-semibold text-foreground">{title()}</Text>
      <Button testID="workspace-dialog-close" class={ICON_BTN_24} accessibilityLabel="Close" onPress={close}>
        <Icon name="x" size={14} tone="muted"/>
      </Button>
    </View>
    {route()==="search"?<SearchPage store={store} onReady={focus=>{focusSearch=focus;}}/>:
      route()==="workspaceSettings"?<WorkspaceSettingsPage store={store}/>:<PluginStorePage store={store}/>}
    </Dialog>;
  });
  return <>{dialog()}</>;
}

/**
 * Mirrors `packages/client/src/components/workspacePages/WorkspacePageHost.tsx`:
 * Floating `rounded-lg bg-card` page over the editor column with a 40px draggable
 * top strip, `×` page close button, and right-hand frameless `WindowControls`.
 */
export function WorkspacePageHost(props: { store: KaxStore }) {
  const { store } = props;
  const page = () => store.activeWorkspacePage();
  const title=()=>{
    const route=page();
    if (!route) return "";
    if (route==="newProject") return creationLabels(store).project.panel.newTitle;
    if (route==="importProjects") return creationLabels(store).pages.page.importProjectsTitle;
    return route==="home" && store.shared.selected()?workspace.page.startTitle:PAGE_LABELS[route];
  };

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
            <Text class="shrink truncate text-foreground text-sm font-medium">{title()}</Text>
            <DragSpacer id="page-drag"/>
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
            <WindowControls store={store}/>
          </View>

          <View class="flex-1">
            {page() === "home" ? (
              store.shared.selected() ? <WorkspaceHomePage store={store}/> : <LocalHomePage store={store} />
            ) : page() === "newProject" ? (
              <NewProjectPage store={store} />
            ) : page() === "importProjects" ? (
              <ImportProjectsPage store={store} />
            ) : page() === "projects" ? (
              <ProjectsPage store={store} />
            ) : (
              <ArchivedPage store={store} />
            )}
          </View>
        </View>
      ) : null}
    </View>
  );
}
