import { describe, expect, it, vi } from "vitest";
import type { MachinePluginStateMsg } from "@kax/protocol";
import { ownsPoint, PLUGIN_EXTENSION_MAX_BYTES, PLUGIN_EXTENSIONS_QUERY, pluginExtensionRegistration, queryExtensions, type PluginExtensionDeps } from "./pluginExtensions.js";

const POINT = "kax.git-panel.reviewRequests";
const owner = { pluginId: "kax.git-panel", contributionId: "kax.git-panel.summary", instanceId: "i", machineId: "m", sessionId: "s" };

function plugin(id: string, extra: Partial<MachinePluginStateMsg> = {}, contributions: unknown[] = []): MachinePluginStateMsg {
  return { enabled: true, ...extra, manifest: { id, name: id, version: "1.0.0", engines: { kax: "*" }, permissions: [], contributions } } as MachinePluginStateMsg;
}
const git = plugin("kax.git-panel", {}, [{ kind: "extensionPoint", id: POINT, version: "1.0.0", mode: "collection" }]);
const forge = (id: string, extra: Partial<MachinePluginStateMsg> = {}, access = "read") => plugin(id, extra, [
  { kind: "service", id: `${id}.s`, name: "S", scope: { min: "session", max: "session" }, runtime: "daemon", methods: [{ name: "reviews", access }] },
  { kind: "extension", id: `${id}.r`, target: POINT, version: "^1.0.0", handler: "reviews" },
]);

function deps(roster: MachinePluginStateMsg[], answer: (pluginId: string) => unknown = () => ({ ok: true, value: { requests: [] } })) {
  const call = vi.fn(async (identity: { pluginId: string }, _method: string, _params: unknown, _timeoutMs: number) => {
    const value = answer(identity.pluginId);
    if (value instanceof Error) throw value;
    return value;
  });
  const result: PluginExtensionDeps = { roster: () => roster, call };
  return Object.assign(result, { call });
}

describe("the extension broker", () => {
  it("owns a point only under the caller's own id, one segment deep", () => {
    expect(ownsPoint(POINT, "kax.git-panel")).toBe(true);
    expect(ownsPoint(POINT, "kax.github")).toBe(false);
    expect(ownsPoint("kax.git-panel.a.b", "kax.git-panel")).toBe(false);
  });

  it("calls each enabled contributor's own handler with the owner frame's context and unwraps the envelope", async () => {
    const d = deps([git, forge("kax.github")]);
    const outcomes = await queryExtensions(owner, POINT, { x: 1 }, d);
    expect(outcomes).toEqual([{ pluginId: "kax.github", pluginName: "kax.github", extensionId: "kax.github.r", status: "ready", value: { requests: [] } }]);
    expect(d.call).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "kax.github", contributionId: "kax.github.r", machineId: "m", sessionId: "s" }), "reviews", { point: POINT, params: { x: 1 } }, expect.any(Number));
  });

  it("refuses a point the caller does not own or did not declare", async () => {
    await expect(queryExtensions({ ...owner, pluginId: "kax.github" }, POINT, null, deps([git]))).rejects.toThrow(/does not own/);
    await expect(queryExtensions(owner, POINT, null, deps([plugin("kax.git-panel")]))).rejects.toThrow(/declares no extension point/);
  });

  it("settles each contributor alone: blocked, write handlers, failures and oversize answers never hide the others", async () => {
    const roster = [git, forge("a.ok"), forge("b.blocked", { blocked: ["Needs Git, which is turned off."] }), forge("c.write", {}, "write"), forge("d.fails"), forge("e.huge"), forge("f.off", { enabled: false })];
    const d = deps(roster, (id) => id === "d.fails" ? new Error("gh is not signed in") : id === "e.huge" ? { ok: true, value: "x".repeat(PLUGIN_EXTENSION_MAX_BYTES) } : { ok: true, value: id });
    const outcomes = await queryExtensions(owner, POINT, null, d);
    expect(outcomes.map((o) => [o.pluginId, o.status])).toEqual([["a.ok", "ready"], ["b.blocked", "unavailable"], ["c.write", "unavailable"], ["d.fails", "error"], ["e.huge", "error"]]);
    expect(d.call).toHaveBeenCalledTimes(3);
    expect(outcomes[1]).toMatchObject({ message: "Needs Git, which is turned off." });
  });

  it("reports a router's own refusal envelope as an error", async () => {
    const outcomes = await queryExtensions(owner, POINT, null, deps([git, forge("a.ok")], () => ({ ok: false, error: { message: "Only the owner can read GitHub here." } })));
    expect(outcomes[0]).toMatchObject({ status: "error", message: "Only the owner can read GitHub here." });
  });

  it("registers only its own method, read-classified", () => {
    const request = (method: string) => ({ method } as never);
    expect(pluginExtensionRegistration(request("kax-plugin-bridge.open"), undefined)).toBeUndefined();
    expect(pluginExtensionRegistration(request(PLUGIN_EXTENSIONS_QUERY), undefined)?.effect).toBe("read");
  });
});
