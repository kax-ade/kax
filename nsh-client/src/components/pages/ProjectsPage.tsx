import { Scroll, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import type { KaxStore } from "../../store";
import { projectEntries, projectKey, registeredProject, writable } from "../../projects";
import { workspace } from "../../../../packages/client/src/i18n/catalogs/en/workspace";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { Icon } from "../../ui/icons";
import { ICON_BTN_24, TOOLTIP_CLASS } from "../../ui/tokens";

export function ProjectsPage(props: {store: KaxStore}) {
  const {store} = props;
  const entries = () => projectEntries(store.projects());
  const labels = workspace.page;
  const canCreate = () => !store.shared.selected() || store.shared.workspaces().some(w =>
    w.workspaceId === store.shared.selected() && writable(w));
  return <View class="flex-1 bg-background">
    <View class="flex-row items-center gap-3 px-5 py-3 border-b border-divider">
      <View class="flex-1">
        <Text class="text-sm font-semibold text-foreground">{labels.projectsTitle}</Text>
        <Text class="text-xs text-muted-foreground">{labels.projectsCount.replace("{{count}}",String(entries().length))}</Text>
      </View>
      {canCreate() ? <Button testID="projects-create" accessibilityLabel={session.chatList.addProjectAria}
        class="rounded-md flex-row items-center gap-1 px-2 py-1 border border-divider hover:bg-accent"
        onPress={() => {if (canCreate()) store.openWorkspacePage("newProject");}}>
        <Icon name="plus" size={14} /><Text class="text-xs text-foreground">{session.chatList.addProject}</Text>
      </Button> : null}
    </View>
    <Scroll class="flex-1" contentClass="p-4 gap-2" accessibilityLabel={labels.projectsAria}>
      {!entries().length ? <Text class="text-sm text-muted-foreground">{labels.projectsEmpty}</Text> : null}
      {entries().map(entry => {
        const { root, folders } = entry;
        const edit = () => store.projectDialog.set({entry, section:"General"});
        const label = labels.editProjectAria.replace("{{name}}",()=>root.name);
        const count = store.listed().filter(s => {
          const registered = registeredProject(s,store.projects());
          return registered && projectKey(registered) === entry.key;
        }).length;
        const details = labels.projectDetails.replace("{{checkouts}}",String(folders.length)).replace("{{sessions}}",String(count));
        return <View class="rounded-md border border-divider px-3 py-2 flex-row items-center gap-3">
          <Button testID={"project-card-" + root.name} accessibilityLabel={root.name} accessibilityDescription={details} class="flex-1" onPress={edit}>
            <Text class="text-foreground text-sm font-medium truncate">{root.name}</Text>
            <Text class="text-muted-foreground text-xs">{details}</Text>
          </Button>
          <Button testID={"edit-" + (root.sharedId || root.projectId)} accessibilityLabel={label} class={ICON_BTN_24} onPress={edit}
            tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label}</Text></Tooltip>}>
            <Icon name="pencil" size={16} />
          </Button>
        </View>;
      })}
    </Scroll>
  </View>;
}
