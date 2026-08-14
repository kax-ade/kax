import { describe, expect, it } from "vitest";
import { buildArtifact } from "./build.js";

/**
 * Keywords that may legally sit beside a `$ref`, because they are annotations and
 * carry no validation effect in any draft.
 *
 * Everything else is an assertion or an applicator, and those are the reason this
 * fence exists — see below.
 */
const ANNOTATIONS = new Set([
  "$comment",
  "default",
  "deprecated",
  "description",
  "examples",
  "readOnly",
  "title",
  "writeOnly",
]);

/** Every `$ref` object in the tree that has a sibling outside the allowlist. */
const assertionSiblings = (root: unknown): { pointer: string; siblings: string[] }[] => {
  const found: { pointer: string; siblings: string[] }[] = [];
  const walk = (node: unknown, pointer: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${pointer}/${index}`));
      return;
    }
    if (node === null || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (typeof record["$ref"] === "string") {
      const siblings = Object.keys(record).filter((k) => k !== "$ref" && !ANNOTATIONS.has(k));
      if (siblings.length > 0) found.push({ pointer, siblings: siblings.sort() });
    }
    for (const [key, value] of Object.entries(record)) walk(value, `${pointer}/${key}`);
  };
  walk(root, "#/$defs");
  return found;
};

/**
 * This fence guards the emitter's load-bearing compromise.
 *
 * `zod-to-json-schema` has no draft 2020-12 target, so the artifact is emitted as
 * draft-7 and then relabelled with the 2020-12 `$schema` URI. That is sound only for
 * the keyword subset actually emitted — and `$ref` sibling handling is the one place
 * where the two drafts disagree about *validation*, not just about spelling:
 *
 *   draft-7   : every sibling of `$ref` is IGNORED.
 *   2020-12   : siblings are EVALUATED alongside the reference.
 *
 * So a `{"$ref": ..., "minLength": 3}` means two different things before and after the
 * relabelling, and the constraint would appear or vanish with no diff to the schema. It
 * also splits our consumers: a reader using a draft-7 validator would silently drop it.
 *
 * Today the only siblings present are `default` (7 sites), which is inert in both drafts,
 * so the relabelling is safe. This test is what keeps that true — the splice in `emit.ts`
 * and the rewriting in `hoist.ts` both attach keys to objects that may hold a `$ref`.
 */
describe("$ref siblings", () => {
  it.each(["permissive", "codegen"] as const)(
    "the %s artifact has no assertion beside a $ref",
    async (variant) => {
      const artifact = await buildArtifact(variant);
      expect(assertionSiblings(artifact.$defs)).toEqual([]);
    },
  );

  it("would catch an assertion introduced beside a $ref", async () => {
    // A fence that cannot fail reads as coverage. Prove this one fires, rather than
    // trusting that the empty result above means it is watching anything.
    const artifact = await buildArtifact("permissive");
    const poisoned = JSON.parse(JSON.stringify(artifact.$defs)) as Record<
      string,
      { properties?: Record<string, Record<string, unknown>> }
    >;
    const target = poisoned["SessionSummary"]?.properties?.["state"];
    expect(target?.["$ref"], "fixture assumes SessionSummary.state is a $ref").toBeTypeOf("string");
    target!["minLength"] = 3;

    expect(assertionSiblings(poisoned)).toEqual([
      { pointer: "#/$defs/SessionSummary/properties/state", siblings: ["minLength"] },
    ]);
  });
});
