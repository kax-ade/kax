import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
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

  function sessionCountFor(projectRoot: string, projectId?: string): number {
    return store.sessions().filter((s) => {
      if (s.parentSessionId) return false;
      if (projectId && s.projectId === projectId) return true;
      return Boolean(projectRoot && s.cwd === projectRoot);
    }).length;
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
          <Button
            testID="projects-refresh-btn"
            class="px-2.5 py-1.5 rounded-md bg-card border border-border hover:bg-row-hover flex-row items-center gap-1.5"
            onPress={() => store.refresh()}
          >
            <Icon name="refresh" size={13} tone="muted" />
            <Text class="text-foreground text-xs">Refresh</Text>
          </Button>
        </View>

        {store.projects().length === 0 ? (
          <View class="p-6 rounded-lg bg-card border border-border items-center gap-2">
            <Icon name="folder" size={20} tone="muted" />
            <Text class="text-foreground text-sm font-medium">No projects registered yet</Text>
            <Text class="text-muted-foreground text-xs">
              Start a chat in any repository folder or connect a daemon with registered projects.
            </Text>
            <Button
              class="mt-1 px-3 py-1.5 rounded-md bg-primary hover:bg-primary/90"
              onPress={() => store.openNewChatDraft()}
            >
              <Text class="text-primary-foreground text-xs font-medium">New chat</Text>
            </Button>
          </View>
        ) : (
          <View class="gap-2.5">
            <Text class={EYEBROW}>{`${store.projects().length} projects`}</Text>
            {store.projects().map((project) => {
              const root = project.path || project.repoRoot || "";
              const count = sessionCountFor(root, project.projectId || project.id);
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
                        {`${count} ${count === 1 ? "chat" : "chats"}`}
                      </Text>
                    </View>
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
