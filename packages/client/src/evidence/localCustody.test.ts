// @vitest-environment node
import { describe, expect, it } from "vitest";
import { LocalEvidenceCustody } from "./localCustody.js";
import { evidenceScopeKey } from "./schema.js";
const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";
function storage() { const values = new Map<string, string>(); return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } }; }
describe("local evidence custody", () => {
  it("retains profile identity across host recreation and isolates viewers and machines", () => {
    const disk = storage(), host = new LocalEvidenceCustody(disk, () => first);
    const scope = host.scope("viewer", "machine", "/project");
    expect(new LocalEvidenceCustody(disk, () => second).scope("viewer", "machine", "/project")).toEqual(scope);
    expect(evidenceScopeKey(host.scope("other", "machine", "/project"))).not.toBe(evidenceScopeKey(scope));
    expect(evidenceScopeKey(host.scope("viewer", "other", "/project"))).not.toBe(evidenceScopeKey(scope));
    expect(scope.machineIdentity).toBe("local:machine");
  });
  it("fails closed in a live host after profile loss and hides old records in a new host", () => {
    const disk = storage(), host = new LocalEvidenceCustody(disk, () => first);
    const before = host.scope("viewer", "machine", "/project");
    disk.values.clear();
    expect(() => host.scope("viewer", "machine", "/project")).toThrow("profile changed");
    expect(new LocalEvidenceCustody(disk, () => second).scope("viewer", "machine", "/project")).not.toEqual(before);
  });
  it("refuses blocked, corrupt and non-retaining profile storage", () => {
    for (const disk of [
      { getItem: () => { throw new Error("blocked"); }, setItem: () => {} },
      { getItem: () => "corrupt", setItem: () => {} },
      { getItem: () => null, setItem: () => {} },
    ]) expect(() => new LocalEvidenceCustody(disk, () => first).scope("v", "m", "/p")).toThrow("unavailable");
  });
});
