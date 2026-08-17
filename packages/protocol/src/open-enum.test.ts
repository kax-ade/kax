import { describe, expect, it } from "vitest";
import { z } from "zod";
import { OPEN_ENUM_EXPORTS, openEnum, openEnumMembers } from "./open-enum.js";
import * as barrel from "./index.js";

describe("openEnum", () => {
  const Kind = openEnum(["read", "edit"]);

  it("accepts a value it knows", () => {
    expect(Kind.parse("read")).toBe("read");
  });

  /**
   * The whole point, and the thing a `z.enum` cannot do: a value minted by a newer peer
   * survives the decode **as itself**. Degrading it to `undefined` (`.catch()`) or to a
   * sentinel would be a different rule — this one is *preserve*, so the value can be
   * rendered, logged and echoed back unchanged.
   */
  it("preserves a value it does not know", () => {
    expect(Kind.parse("switch_mode")).toBe("switch_mode");
    expect(Kind.parse("_cadre_terminal")).toBe("_cadre_terminal");
  });

  it("still refuses a non-string and an empty string", () => {
    expect(Kind.safeParse(7).success).toBe(false);
    expect(Kind.safeParse(null).success).toBe(false);
    expect(Kind.safeParse("").success).toBe(false);
  });

  it("reports its known members, and reports nothing for a plain schema", () => {
    expect(openEnumMembers(Kind)).toEqual(["read", "edit"]);
    expect(openEnumMembers(z.string())).toBeUndefined();
    expect(openEnumMembers(z.enum(["read"]))).toBeUndefined();
    expect(openEnumMembers(undefined)).toBeUndefined();
  });

  it("refuses an empty member list", () => {
    // @ts-expect-error - the type forbids it too; this pins the runtime refusal.
    expect(() => openEnum([])).toThrow(/at least one/);
  });

  it("refuses a duplicate member", () => {
    expect(() => openEnum(["read", "read"])).toThrow(/duplicate/);
  });

  /**
   * A member the wire refuses would be a variant no message could select — and the Rust
   * generator refuses it too, so authoring one would turn a regenerate red rather than here.
   */
  it("refuses an empty member", () => {
    expect(() => openEnum(["read", ""])).toThrow(/empty member/);
  });
});

/**
 * The uniform rule, applied. Each of these was previously a hand-rolled instance of the
 * same intent — `z.string()` with a prose comment saying "treat an unknown value as
 * unspecified" — which is a convention a decoder cannot be held to. `OPEN_ENUM_EXPORTS`
 * names them so the emitter marks them and the Rust generator can derive its `Unknown`
 * arm, rather than each language transcribing the tolerance by hand.
 */
describe("the adopted open enums", () => {
  it("names every open enum the barrel exports", () => {
    const found = Object.entries(barrel)
      .filter(([, value]) => openEnumMembers(value) !== undefined)
      .map(([name]) => name)
      .sort();
    expect(found).toEqual([...OPEN_ENUM_EXPORTS].sort());
  });

  it.each([
    ["ModeRefusalReason", "vendor-has-no-adapter"],
    ["FsDenialReason", "outside-roots"],
    ["ToolKind", "read"],
    ["ToolCallStatus", "pending"],
    ["PlanEntryStatus", "pending"],
    ["PlanEntryPriority", "high"],
    ["InjectedSpanKind", "system_reminder"],
  ])("%s knows %s and preserves a value it does not", (name, known) => {
    const schema = (barrel as Record<string, unknown>)[name] as z.ZodType<string>;
    expect(schema).toBeDefined();
    expect(openEnumMembers(schema)).toContain(known);
    expect(schema.parse(known)).toBe(known);
    expect(schema.parse("a-value-from-2027")).toBe("a-value-from-2027");
  });
});
