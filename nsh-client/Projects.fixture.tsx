import { mount, Text, View, signal } from "nsh";
import { Button } from "nsh/base";
import { ChatList } from "./src/components/ChatList";
import { WorkspacePageHost } from "./src/components/pages/WorkspacePageHost";
import { ProjectSettings } from "./src/components/pages/ProjectSettings";
import type { ProjectInfo } from "./src/types";
import { createKaxStore } from "./src/store";

mount(() => {
  const store = createKaxStore();
  const registered = signal(false);
  const manage = signal(false);
  const projects = signal<ProjectInfo[]>([]);
  const detected = ["Alpha", "Beta"].map(name => ({
    name, path: "C:/work/" + name, sessionCount: 3, lastActiveAt: "",
  }));
  const rows = Array.from({ length: 21 }, (_, i) => ({
    sessionId: String(i), title: `Chat ${i + 1}`, cwd: "C:/work/Sample", vendor: "codex",
    machineId: "m", lastSeq: 1,
  }));
  store.daemonInfo.set({machineId:"m"});
  const managed: typeof store = { ...store, projects,
      previewFolder: async path => path,
      importableFolders: signal(detected),
      changeProject: async action => {
        if ("remove" in action) {
          const folder = projects().find(p => p.projectId === action.remove)!;
          projects.update(ps => ps.filter(p => p.projectId !== action.remove));
          managed.importableFolders.set(detected.filter(f => !projects().some(p => p.path === f.path)));
          return folder;
        }
        const name = action.path.split("/").pop()!;
        const project = { projectId: name, name, machineId:"m", path: action.path, parentProjectId: action.parent };
        projects.update(ps => [...ps.filter(p => p.projectId !== name), project]);
        managed.importableFolders.set(detected.filter(f => !projects().some(p => p.path === f.path)));
        return project;
      },
    };
  return <View class="flex-1">
    <Button testID="manage" onPress={() => { manage.set(true); store.openWorkspacePage("projects"); }}><Text>Manage</Text></Button>
    {manage() ? <WorkspacePageHost store={managed} /> : <View class="w-[308px]">
    <Button testID="register" onPress={() => registered.set(true)}><Text>Register</Text></Button>
    <ChatList store={{ ...store,
      projects: () => registered() ? [{ machineId: "m", projectId: "p", name: "MyProject", path: "C:/work/Sample" }] : [],
      filteredSessions: () => rows,
    }} />
    </View>}
    {store.projectDialog() ? <ProjectSettings store={managed} /> : null}
  </View>;
});
