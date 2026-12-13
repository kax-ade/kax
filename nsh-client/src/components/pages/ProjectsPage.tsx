import { Scroll, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import type { KaxStore } from "../../store";
import { projectEntries, registeredProject } from "../../projects";
import { Icon } from "../../ui/icons";
import { ICON_BTN_24, TOOLTIP_CLASS } from "../../ui/tokens";

export function ProjectsPage(props: {store: KaxStore}) {
  const {store} = props;
  const entries = () => projectEntries(store.projects());
  return <View class="flex-1 bg-background">
    <View class="flex-row items-center gap-3 px-5 py-3 border-b border-divider">
      <View class="flex-1">
        <Text class="text-sm font-semibold text-foreground">Projects</Text>
        <Text class="text-xs text-muted-foreground">{entries().length + (entries().length === 1 ? " project" : " projects")}</Text>
      </View>
      {!store.shared.selected() ? <Button testID="projects-import" class="rounded-md px-2 py-1 hover:bg-accent" onPress={() => store.openWorkspacePage("importProjects")}>
        <Text class="text-xs text-foreground">Import projects</Text>
      </Button> : null}
      <Button testID="projects-create" class="rounded-md flex-row items-center gap-1 px-2 py-1 border border-divider hover:bg-accent" onPress={() => store.openWorkspacePage("newProject")}>
        <Icon name="plus" size={14} /><Text class="text-xs text-foreground">Add project</Text>
      </Button>
    </View>
    <Scroll class="flex-1" contentClass="p-4 gap-2">
      {!entries().length ? <Text class="text-sm text-muted-foreground">No projects yet.</Text> : null}
      {entries().map(entry => {
        const { root, folders } = entry;
        const edit = () => store.projectDialog.set({entry, section:root.sharedId ? "Folders" : "General"});
        const count = store.listed().filter(s => registeredProject(s, store.projects()) === root).length;
        return <View class="rounded-md border border-divider px-3 py-2 flex-row items-center gap-3">
          <Button testID={"project-card-" + root.name} class="flex-1" onPress={edit}>
            <Text class="text-foreground text-sm font-medium truncate">{root.name}</Text>
            <Text class="text-muted-foreground text-xs">{folders.length + (folders.length === 1 ? " folder" : " folders") + " · " + count + (count === 1 ? " session" : " sessions")}</Text>
          </Button>
          <Button testID={"edit-" + (root.sharedId || root.projectId)} accessibilityLabel={"Edit " + root.name} class={ICON_BTN_24} onPress={edit}
            tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{"Edit " + root.name}</Text></Tooltip>}>
            <Icon name="pencil" size={16} />
          </Button>
        </View>;
      })}
    </Scroll>
  </View>;
}
