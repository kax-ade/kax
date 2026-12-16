import { effect, Scroll, Text, View, type ViewRef } from "nsh";
import { Button, Tooltip } from "nsh/base";
import type { KaxStore } from "../../store";
import { projectEntries, projectKey, registeredProject, writable } from "../../projects";
import { sidebarCatalog } from "../../locale";
import { Icon } from "../../ui/icons";
import { ICON_BTN_24, TOOLTIP_CLASS } from "../../ui/tokens";

export function ProjectsPage(props: {store: KaxStore}) {
  const {store} = props;
  // Opening the folder picker replaces the settings dialog, losing its native opener.
  // Rows can also be rebuilt while the dialog is open, e.g. after adding a folder.
  const controls=new Map<string,ViewRef>();
  let opener: string | undefined;
  effect(()=>{
    if (store.projectDialog() || !opener) return;
    const target=opener;
    opener=undefined;
    const timer=setTimeout(()=>controls.get(target)?.focus(),0);
    return ()=>clearTimeout(timer);
  });
  const entries = () => projectEntries(store.projects());
  const copy = () => sidebarCatalog(store.settings().locale);
  const labels = () => copy().workspace.page;
  const canCreate = () => !store.shared.selected() || store.shared.workspaces().some(w =>
    w.workspaceId === store.shared.selected() && writable(w));
  return <View class="flex-1 bg-background">
    <View class="flex-row items-center gap-3 px-5 py-3 border-b border-divider">
      <View class="flex-1">
        <Text class="text-sm font-semibold text-foreground">{labels().projectsTitle}</Text>
        <Text class="text-xs text-muted-foreground">{labels().projectsCount.replace("{{count}}",String(entries().length))}</Text>
      </View>
      {canCreate() ? <Button testID="projects-create" accessibilityLabel={copy().session.chatList.addProjectAria}
        class="rounded-md flex-row items-center gap-1 px-2 py-1 border border-divider hover:bg-accent"
        onPress={() => {if (canCreate()) store.openWorkspacePage("newProject");}}>
        <Icon name="plus" size={14} /><Text class="text-xs text-foreground">{copy().session.chatList.addProject}</Text>
      </Button> : null}
    </View>
    <Scroll class="flex-1" contentClass="p-4 gap-2" accessibilityLabel={labels().projectsAria}>
      {!entries().length ? <Text class="text-sm text-muted-foreground">{labels().projectsEmpty}</Text> : null}
      {(() => {
        controls.clear();
        return entries().map(entry => {
          const { root, folders } = entry;
          const card="card:"+entry.key;
          const pencil="edit:"+entry.key;
          const edit = (target:string) => {
            opener=target;
            store.projectDialog.set({entry, section:"General"});
          };
          const label = labels().editProjectAria.replace("{{name}}",()=>root.name);
          const count = store.listed().filter(s => {
            const registered = registeredProject(s,store.projects());
            return registered && projectKey(registered) === entry.key;
          }).length;
          const details = labels().projectDetails.replace("{{checkouts}}",String(folders.length)).replace("{{sessions}}",String(count));
          return <View class="rounded-md border border-divider px-3 py-2 flex-row items-center gap-3">
            <Button testID={"project-card-" + root.name} accessibilityLabel={root.name} accessibilityDescription={details} class="flex-1" ref={node=>{if(node)controls.set(card,node);}} onPress={()=>edit(card)}>
              <Text class="text-foreground text-sm font-medium truncate">{root.name}</Text>
              <Text class="text-muted-foreground text-xs">{details}</Text>
            </Button>
            <Button testID={"edit-" + (root.sharedId || root.projectId)} accessibilityLabel={label} class={ICON_BTN_24} ref={node=>{if(node)controls.set(pencil,node);}} onPress={()=>edit(pencil)}
              tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label}</Text></Tooltip>}>
              <Icon name="pencil" size={16} />
            </Button>
          </View>;
        });
      })()}
    </Scroll>
  </View>;
}
