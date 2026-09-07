import { expect, it } from "vitest";
import { createSessionStore } from "./store.js";
it("writes a roster and its capability only into the response's connection", () => {
  const store = createSessionStore();
  const machine = { machineId: "same", name: "Mac", online: true, capabilities: [], lastSeenAt: "" };
  store.getState().setMachines([machine]);
  store.getState().setMachinePlugins("same", [], false);
  const server = { serverId: "relay-b", relayUrl: "https://relay.test", userId: "u", displayName: "User", publicKey: "pk", secretKey: "sk" };
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
  store.getState().setMachines([machine]);
  store.getState().setMachinePlugins("same", [], { supportsProjectContext: true, supportedLevels: ["machine", "project", "session"] }, server.serverId);
  expect(store.getState().machines.get("same")?.supportsProjectContext).toBe(true);
  expect(store.getState().machines.get("same")?.supportedLevels).toEqual(["machine", "project", "session"]);
  expect(store.getState().contexts.get("local")?.machines.get("same")?.supportsProjectContext).toBe(false);
  expect(store.getState().contexts.get("local")?.machines.get("same")?.supportedLevels).toBeUndefined();
});

it("still takes the older boolean alone", () => {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m", name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]);
  store.getState().setMachinePlugins("m", [], true);
  expect(store.getState().machines.get("m")?.supportsProjectContext).toBe(true);
  expect(store.getState().machines.get("m")?.supportedLevels).toBeUndefined();
});
