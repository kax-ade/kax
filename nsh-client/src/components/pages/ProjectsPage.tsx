import { Scroll, Text, View, signal } from "nsh";
import { Button, Input } from "nsh/base";
import { projectRoot, registeredProject } from "../../projects";
import type { ProjectInfo } from "../../types";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { EYEBROW, PAGE_TITLE } from "../../ui/tokens";

/**
 * Mirrors `packages/client/src/components/project/ProjectsPage.tsx`:
 * Displays registered local and remote projects with folder paths, session counts,
 * and one-click actions (New chat here, Browse files, Open Git diff).
 */
export function ProjectsPage(props: { store: KaxStore }) {
  const { store } = props;

  const mode = signal<"list" | "create" | "import" | "edit">("list");
  const parent = signal<string | undefined>(undefined);
  const path = signal("");
  const selected = signal<string[]>([]);
  const removing = signal("");
  const busy = signal(false);
  const error = signal("");
  const local = () => ["all", "local"].includes(store.machineFilter());
  const roots = () => store.projects().filter(p => projectRoot(p, store.projects()) === p);
  const folders = (root: ProjectInfo) => store.projects().filter(p => projectRoot(p, store.projects()) === root);
  const field = "px-3 py-2 rounded-md border border-border text-foreground text-sm";
  const secondary = "px-2.5 py-1.5 rounded-md border border-border hover:bg-row-hover";
  const primary = "px-3 py-1.5 rounded-md bg-primary hover:bg-primary/90";

  function open(next: ReturnType<typeof mode>, projectId?: string) {
    if (busy()) return;
    mode.set(next);
    parent.set(projectId);
    path.set("");
    selected.set([]);
    removing.set("");
    error.set("");
  }

  function toggle(folder: string) {
    if (!folder || busy()) return;
    selected.update(prev => prev.includes(folder) ? prev.filter(p => p !== folder) : [...prev, folder]);
  }

  async function save(remove?: string) {
    if (busy()) return;
    const paths = [...new Set([...selected(), path().trim()].filter(Boolean))];
    if (!remove && !paths.length) return;
    busy.set(true);
    error.set("");
    try {
      if (remove) await store.changeProject({ remove });
      else for (const folder of paths) {
        const project = await store.changeProject({ path: folder, parent: parent() });
        if (mode() === "create" && !parent()) parent.set(project.projectId);
        selected.update(prev => prev.filter(p => p !== folder));
        if (path().trim() === folder) path.set("");
      }
      busy.set(false);
      open("list");
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Scroll class="flex-1 bg-background" contentClass="p-6 items-center">
      <View class="w-full max-w-3xl gap-4">
        <View class="flex-row items-center justify-between gap-3">
          <View class="gap-0.5">
            <Text class={PAGE_TITLE}>Projects</Text>
            <Text class="text-muted-foreground text-xs">
              Registered repositories and folders across your connected machines
            </Text>
          </View>
          {local() && mode() === "list" ? (
            <View class="flex-row gap-2">
              <Button testID="projects-import" class={secondary} onPress={() => open("import")}>
                <Text class="text-foreground text-xs">Import projects</Text>
              </Button>
              <Button testID="projects-create" class={primary} onPress={() => open("create")}>
                <Text class="text-primary-foreground text-xs">Create project</Text>
              </Button>
            </View>
          ) : null}
          <Button
            testID="projects-refresh-btn"
            class="px-2.5 py-1.5 rounded-md bg-card border border-border hover:bg-row-hover flex-row items-center gap-1.5"
            onPress={() => store.refresh()}
          >
            <Icon name="refresh" size={13} tone="muted" />
            <Text class="text-foreground text-xs">Refresh</Text>
          </Button>
        </View>

        {mode() !== "list" && local() ? (
          <View class="gap-3">
            <View class="flex-row items-center justify-between">
              <Text class="text-foreground font-semibold text-sm">
                {mode() === "import" ? "Import projects" : mode() === "create" ? "New project" :
                  store.projects().find(p => p.projectId === parent())?.name || "Project folders"}
              </Text>
              <Button class={secondary} onPress={() => open("list")}><Text class="text-foreground text-xs">Cancel</Text></Button>
            </View>
            {mode() === "edit" ? store.projects().filter(p => p.projectId === parent() || p.parentProjectId === parent()).map(p => (
              <View class="gap-1">
                <View class="flex-row items-center gap-2">
                  <Icon name="folder" size={14} />
                  <Text class="flex-1 text-foreground text-xs">{p.path}</Text>
                  <Button class={secondary} onPress={() => removing.set(p.projectId || "")}>
                    <Text class="text-foreground text-xs">Remove</Text>
                  </Button>
                </View>
                {removing() === p.projectId ? (
                  <View class="flex-row gap-2 items-center">
                    <Text class="text-muted-foreground text-xs flex-1">Unregister this folder? Files and chats stay on disk.</Text>
                    <Button class={secondary} onPress={() => removing.set("")}><Text class="text-foreground text-xs">Cancel</Text></Button>
                    <Button class={secondary} onPress={() => void save(p.projectId)}><Text class="text-destructive text-xs">Remove folder</Text></Button>
                  </View>
                ) : null}
              </View>
            )) : null}
            {mode() !== "import" ? (
              <View class="gap-2">
                <View class="flex-row gap-2 items-center">
                  <Input testID="project-path" class={field + " flex-1"} placeholder="Local folder path" value={path()}
                    onChange={e => path.set(e.value)}
                    onSubmit={() => { if (!selected().includes(path().trim())) toggle(path().trim()); path.set(""); }} />
                  <Button class={secondary} onPress={() => { if (!selected().includes(path().trim())) toggle(path().trim()); path.set(""); }}>
                    <Text class="text-foreground text-xs">Add to list</Text>
                  </Button>
                </View>
                {selected().map(p => (
                  <Button class="flex-row items-center gap-2" onPress={() => toggle(p)}>
                    <Icon name="x" size={12} /><Text class="text-foreground text-xs">{p}</Text>
                  </Button>
                ))}
              </View>
            ) : null}
            <View class="flex-row justify-between items-center">
              <Text class="text-muted-foreground text-xs">{`Detected folders (${store.importableFolders().length})`}</Text>
              {mode() === "import" && store.importableFolders().length ? (
                <Button testID="folders-all" class={secondary} onPress={() => selected.set(selected().length ? [] : store.importableFolders().map(f => f.path))}>
                  <Text class="text-foreground text-xs">{selected().length ? "Clear selection" : "Select all"}</Text>
                </Button>
              ) : null}
            </View>
            {store.importableFolders().map((f,i) => (
              <Button testID={`folder-${i}`} class="flex-row gap-3 items-center rounded-md p-2 hover:bg-row-hover" onPress={() => toggle(f.path)}>
                <View class="w-4 h-4 items-center justify-center rounded border border-border">
                  {selected().includes(f.path) ? <Icon name="check" size={13} /> : null}
                </View>
                <View class="flex-1">
                  <Text class="text-foreground text-sm font-medium">{f.name}</Text>
                  <Text class="text-muted-foreground text-xs">{f.path}</Text>
                </View>
                <Text class="text-muted-foreground text-xs">{`${f.sessionCount} ${f.sessionCount === 1 ? "session" : "sessions"}`}</Text>
              </Button>
            ))}
            {error() ? <Text class="text-destructive text-xs">{error()}</Text> : null}
            <Button testID="projects-submit" class={primary + " self-start"} disabled={busy() || (!selected().length && !path().trim())} onPress={() => void save()}>
              <Text class="text-primary-foreground text-xs">{busy() ? "Saving…" : mode() === "import" ? "Import selected folders" : mode() === "create" ? "Create project" : "Add folder"}</Text>
            </Button>
          </View>
        ) : store.projects().length === 0 ? (
          <View class="p-6 rounded-lg bg-card border border-border items-center gap-2">
            <Icon name="folder" size={20} tone="muted" />
            <Text class="text-foreground text-sm font-medium">No projects registered yet</Text>
            <Text class="text-muted-foreground text-xs">
              Create a project or import a folder to see its chats here.
            </Text>
          </View>
        ) : (
          <View class="gap-2.5">
            <Text class={EYEBROW}>{`${roots().length} projects`}</Text>
            {roots().map((project) => {
              const root = project.path || project.repoRoot || "";
              const count = store.listed().filter(s => registeredProject(s, store.projects()) === project).length;
              return (
                <View
                  testID={`project-card-${project.name}`}
                  class="p-3.5 rounded-lg bg-card border border-border gap-2"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-2 flex-1">
                      <Icon name="folder" size={15} tone="foreground" />
                      <Text class="text-foreground text-sm font-semibold truncate">
                        {project.name}
                      </Text>
                    </View>
                    <View class="px-2 py-0.5 rounded bg-accent">
                      <Text class="text-muted-foreground text-[11px]">
                        {`${folders(project).length} folders · ${count} ${count === 1 ? "session" : "sessions"}`}
                      </Text>
                    </View>
                    {local() && project.projectId && project.machineId === store.daemonInfo()?.machineId ? (
                      <Button testID={`edit-${project.projectId}`} class={secondary} accessibilityLabel="Edit project" onPress={() => open("edit", project.projectId)}>
                        <Icon name="pencil" size={13} />
                      </Button>
                    ) : null}
                  </View>

                  {root ? (
                    <Text class="text-muted-foreground text-xs font-mono truncate">{root}</Text>
                  ) : null}

                  <View class="flex-row flex-wrap items-center gap-1.5 pt-1">
                    <Button
                      class="px-2.5 py-1 rounded-md bg-primary hover:bg-primary/90 flex-row items-center gap-1"
                      onPress={() => store.openNewChatDraft(root, project.machineId)}
                    >
                      <Icon name="squarePen" size={12} tone="primaryFg" />
                      <Text class="text-primary-foreground text-xs font-medium">New chat</Text>
                    </Button>
                    {root ? (
                      <Button
                        class="px-2.5 py-1 rounded-md bg-accent hover:bg-row-selected flex-row items-center gap-1"
                        onPress={() => {
                          const isRemote = Boolean(
                            project.machineId &&
                              store.remoteMachines().some((m) => m.machineId === project.machineId),
                          );
                          void store.loadDirectory(
                            root,
                            isRemote ? "relay" : "local",
                            project.machineId || store.activeMachineId(),
                          );
                          store.sidebarTab.set("files");
                          store.closeWorkspacePage();
                        }}
                      >
                        <Icon name="fileCode" size={12} tone="foreground" />
                        <Text class="text-foreground text-xs">Browse files</Text>
                      </Button>
                    ) : null}
                    {root ? (
                      <Button
                        class="px-2.5 py-1 rounded-md bg-accent hover:bg-row-selected flex-row items-center gap-1"
                        onPress={() => {
                          const isRemote = Boolean(
                            project.machineId &&
                              store.remoteMachines().some((m) => m.machineId === project.machineId),
                          );
                          store.refreshGitStatus(root);
                          store.openDiffInReference(
                            null,
                            root,
                            isRemote ? "relay" : "local",
                            null,
                          );
                          store.closeWorkspacePage();
                        }}
                      >
                        <Icon name="gitBranch" size={12} tone="foreground" />
                        <Text class="text-foreground text-xs">Git diff</Text>
                      </Button>
                    ) : null}
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>
    </Scroll>
  );
}
