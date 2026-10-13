import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { MachinePluginState } from "@cadre/protocol";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { AppProvider } from "../react/context.js";
import { SessionGroup } from "./SessionGroup.js";
import type { HostGroup } from "./session-list.js";
import manifest from "../../../../plugins/gear-zero-assets/manifest.json" with { type: "json" };

const open = vi.fn(async (..._args: unknown[]) => {});
const register = vi.hoisted(() => vi.fn());
vi.mock("../workbench/pluginPane.js", () => ({ registerPluginEditor: register }));
const plugin = MachinePluginState.parse({ manifest, enabled: true });
function mount(paths = ["/game"]) {
  const store = createSessionStore();
  store.getState().setMachines([{machineId:"m1",name:"Mac",online:true,capabilities:[],lastSeenAt:""}]);
  store.getState().applyEvent({type:"project.list.result",projects:paths.map((path,index)=>({projectId:`p${index}`,machineId:"m1",name:"Game",path,health:"ok" as const,
    vcs:{kind:"none",refKind:"none" as const,capabilities:{isolation:"none" as const,branches:false,aheadBehind:false,merge:false,fileStatus:false,stage:false,needsConnection:false}}}))});
  store.getState().setMachinePlugins("m1",[plugin],true);
  store.getState().setPluginInstalled("cadre.gear-zero-assets",true);
  render(<AppProvider value={{store,controller:{} as Controller}}><SessionGroup
    group={{key:"game",entryKey:"game",kind:"project",name:"Game",folders:paths.map(path=>({path,name:path})),sessions:[],sessionCount:0,pinned:false}}
    machine={{machineId:"m1",name:"Mac",online:true,paths:[],sessions:[],known:true,seeded:false} satisfies HostGroup}
    pageSize={10} renderRow={()=>null} /></AppProvider>);
  return store;
}
beforeEach(()=>{register.mockReset();open.mockClear();register.mockResolvedValue({open});});
it("hides Assets when the active context is not local",async()=>{
  const store=mount();
  await userEvent.click(screen.getByRole("button",{name:"actions for Game"}));
  await screen.findByRole("menu");
  expect(screen.getByRole("menuitem",{name:"Asset Library"})).toBeTruthy();
  act(()=>store.setState({active:{contextId:"remote"}}));
  expect(screen.queryByRole("menuitem",{name:"Asset Library"})).toBeNull();
});
it("opens Assets in the clicked project without creating a chat",async()=>{
  const store=mount();
  await userEvent.click(screen.getByRole("button",{name:"actions for Game"}));
  await screen.findByRole("menu");
  await userEvent.click(screen.getByRole("menuitem",{name:"Asset Library"}));
  expect(open).toHaveBeenCalledWith(expect.objectContaining({workspacePath:"/game",machineId:"m1"}),"m1","Asset Library");
  expect(open.mock.calls[0]?.[0]).not.toHaveProperty("sessionId");
  expect(store.getState().sessions.size).toBe(0);
});
it("names each checkout and binds the selected directory",async()=>{
  mount(["/game","/game-worktree"]);
  await userEvent.click(screen.getByRole("button",{name:"actions for Game"}));
  await screen.findByRole("menu");
  await userEvent.click(screen.getByRole("menuitem",{name:"Asset Library · /game-worktree"}));
  expect(open).toHaveBeenCalledWith(expect.objectContaining({workspacePath:"/game-worktree"}),"m1","Asset Library");
});
it("removes the project entry when Assets is disabled",async()=>{
  const store=mount();
  await userEvent.click(screen.getByRole("button",{name:"actions for Game"}));
  await screen.findByRole("menu");
  expect(screen.getByRole("menuitem",{name:"Asset Library"})).toBeTruthy();
  await userEvent.keyboard("{Escape}");
  act(()=>store.getState().setMachinePlugins("m1",[{...plugin,enabled:false}],true));
  await userEvent.click(screen.getByRole("button",{name:"actions for Game"}));
  await screen.findByRole("menu");
  expect(screen.queryByRole("menuitem",{name:"Asset Library"})).toBeNull();
});
