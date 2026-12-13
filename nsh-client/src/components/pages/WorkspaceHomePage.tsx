import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { workspace } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { search } from "../../../../packages/client/src/i18n/catalogs/en/search";
import { writable } from "../../projects";
import type { KaxStore } from "../../store";
import { PAGE_TITLE } from "../../ui/tokens";

const labels = workspace.start;

/** Shared workspaces have no local machine to inspect or import from. */
export function WorkspaceHomePage(props:{store:KaxStore}) {
  const store = props.store;
  const selected = () => store.shared.workspaces().find(w=>w.workspaceId === store.shared.selected());
  const canCreate = () => {
    const row = selected();
    return !!row && writable(row);
  };
  return <Scroll class="flex-1" contentClass="items-center">
    <View testID="workspace-home" class="w-full max-w-xl gap-4 p-6">
      <View class="gap-1">
        <Text class={PAGE_TITLE}>{labels.title}</Text>
        <Text class="text-xs text-muted-foreground">{labels.lead}</Text>
      </View>
      <View class="items-start gap-2">
        <Text class="text-xs text-muted-foreground">{labels.createLead}</Text>
        {selected() && !canCreate() ?
          <Text class="text-xs text-muted-foreground">{labels.createNone}</Text> :
          <Button testID="start-create-project" accessibilityLabel={labels.createProjectAria} disabled={!canCreate()}
            class="h-8 px-3 justify-center rounded-md bg-primary disabled:opacity-40"
            onPress={()=>{if (canCreate()) store.openWorkspacePage("newProject");}}>
            <Text class="text-xs font-medium text-primary-foreground">{labels.createProject}</Text>
          </Button>}
        {!selected() ? <Text class="text-xs text-muted-foreground">{labels.createPending}</Text> : null}
      </View>
      <View class="items-start gap-2 border-t border-divider pt-3">
        <Text class="text-xs text-muted-foreground">{labels.searchLead}</Text>
        <Button testID="start-search" class="h-8 px-3 justify-center rounded-md border border-input hover:bg-accent"
          onPress={()=>store.openWorkspacePage("search")}>
          <Text class="text-xs font-medium text-foreground">{search.panel.title}</Text>
        </Button>
      </View>
    </View>
  </Scroll>;
}
