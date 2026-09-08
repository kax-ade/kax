import { ZodDiscriminatedUnion } from "zod";
import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";

/**
 * Every discriminated union must emit members that are *nothing but* a `$ref`, so a Go
 * struct generator has a name for each arm. An arm written as an anonymous object literal
 * inline in the union emits inline, and there is no name to generate.
 *
 * The list below is a floor, not the source of truth: the suite discovers the unions from
 * the barrel, so an eleventh union added later is covered without anyone remembering to
 * come back here. The pin exists so that a discovery pass which silently stopped finding
 * unions — a zod major bump changing the class, say — fails instead of passing over an
 * empty set.
 */
const UNIONS = [
  "SpawnTarget", "ClientCommand", "DaemonEvent", "PtyTarget", "SignalBody",
  "RegistryEvent", "RoomRequest", "DeviceAuthPollResponse", "ArchiveUnwrapMaterial", "UplinkMessage",
  "LoopSchedule", "PluginContribution", "PluginInstallRequest",
];

const discover = (schemas: Record<string, unknown>) =>
  Object.entries(schemas)
    .filter(([, schema]) => schema instanceof ZodDiscriminatedUnion)
    .map(([name]) => name);

describe("discriminated unions", () => {
  it("are all discovered", async () => {
    expect(discover(await collectSchemas()).sort()).toEqual([...UNIONS].sort());
  });

  it("have only $ref members", async () => {
    const schemas = await collectSchemas();
    const { artifact, failures } = emit(schemas, { variant: "permissive" });
    expect(failures).toEqual([]);
    for (const name of discover(schemas)) {
      const def = artifact.$defs[name] as { anyOf?: Record<string, unknown>[] } | undefined;
      expect(def, name).toBeTruthy();
      // Asserted rather than defaulted: a union that stopped emitting `anyOf` at all would
      // otherwise satisfy "no inline member" by having no members to inspect.
      expect(Array.isArray(def!.anyOf), `${name} emits anyOf`).toBe(true);
      expect(def!.anyOf!.length, `${name} has members`).toBeGreaterThan(0);
      def!.anyOf!.forEach((member, index) => {
        // Exactly `{ $ref }` and nothing beside it: a member carrying inline keywords next
        // to a $ref is still describing a shape the generator cannot name.
        expect(Object.keys(member), `${name}.anyOf[${index}]`).toEqual(["$ref"]);
        const ref = member["$ref"];
        expect(typeof ref, `${name}.anyOf[${index}] $ref is a string`).toBe("string");
        const target = String(ref).replace("#/$defs/", "");
        expect(Object.keys(artifact.$defs), `${name}.anyOf[${index}] resolves`).toContain(target);
      });
    }
  });
});
