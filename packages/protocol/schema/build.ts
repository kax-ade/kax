import { ZodSchema } from "zod";
import { collectSchemas, emit, type Artifact, type Variant } from "./emit.js";
import { canonicalAliases, hoistDeepRefs } from "./hoist.js";

/**
 * The two committed files, which differ only in `additionalProperties`: the permissive one
 * is for *validating traffic*, where rejecting an unknown key would break forward
 * compatibility with a newer peer (zod strips, it does not reject); the codegen one stays
 * closed so a struct generator has a complete field list per shape. See {@link emit} for
 * why that inversion matters.
 *
 * `generated.test.ts` asserts this list against a literal, so shrinking it cannot quietly
 * shrink what the freshness gate covers.
 */
export const VARIANTS: ReadonlyArray<readonly [Variant, string]> = [
  ["permissive", "protocol.schema.json"],
  ["codegen", "protocol.codegen.schema.json"],
];

/**
 * One artifact, composed exactly as the fences compose it — `hoistDeepRefs` over `emit`,
 * with the alias map derived from the same schema record.
 *
 * Pass `schemas` to emit both variants from a single collection pass; the writer does,
 * so the two committed files cannot describe two different readings of the barrel.
 */
export const buildArtifact = async (
  variant: Variant,
  schemas?: Record<string, ZodSchema>,
): Promise<Artifact> => {
  const collected = schemas ?? (await collectSchemas());
  const { artifact, failures } = emit(collected, { variant });
  if (failures.length > 0) throw new Error(`emission failed:\n${failures.join("\n")}`);
  return hoistDeepRefs(artifact, canonicalAliases(collected));
};

/** The exact bytes a committed artifact must hold: 2-space indent, trailing newline. */
export const serialise = (artifact: Artifact): string => `${JSON.stringify(artifact, null, 2)}\n`;
