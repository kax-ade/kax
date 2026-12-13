import { mount, Text, View, signal } from "nsh";
import { Button } from "nsh/base";
import { ChatList } from "./src/components/ChatList";
import { ProjectsPage } from "./src/components/pages/ProjectsPage";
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
  return <View class="flex-1">
    <Button testID="manage" onPress={() => manage.set(true)}><Text>Manage</Text></Button>
    {manage() ? <ProjectsPage store={{ ...store, projects,
      importableFolders: signal(detected),
      changeProject: async action => {
        if (!("path" in action)) throw new Error("Not an add");
        const name = action.path.split("/").pop()!;
        const project = { projectId: name, name, path: action.path, parentProjectId: action.parent };
        projects.update(ps => [...ps, project]);
        return project;
      },
    }} /> : <View class="w-[308px]">
    <Button testID="register" onPress={() => registered.set(true)}><Text>Register</Text></Button>
    <ChatList store={{ ...store,
      projects: () => registered() ? [{ machineId: "m", projectId: "p", name: "MyProject", path: "C:/work/Sample" }] : [],
      filteredSessions: () => rows,
    }} />
    </View>}
  </View>;
});
