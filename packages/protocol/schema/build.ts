import type { ZodSchema } from "zod";
import { BUILTIN_MODELS } from "../src/binding.js";
import { PROVIDERS, PROVIDER_IDS } from "../src/providers.js";
import { builtinProviderManifest } from "../src/provider-plugins.js";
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

/**
 * The built-in model floor, as a third committed artifact.
 *
 * **Not a JSON Schema, and it is here for a reason the two above do not share.** `BUILTIN_MODELS`
 * is a *data table*, so the zod → JSON Schema → Rust pipeline cannot carry it — a schema describes
 * shapes, not rows. The daemon is what merges the floor into an advertisement, so Rust needs the
 * rows, and a hand-written second copy in `crates/cadre-protocol/src/builtin_models.rs` would
 * drift the first time somebody retires a model on one side only. Emitting the authored table as
 * bytes gives the Rust copy something to be compared against
 * (`crates/cadre-protocol/tests/builtin_models_fresh.rs`), which is the same trick
 * `generated_fresh.rs` plays on `generated.rs`.
 *
 * Deliberately **not** added to {@link VARIANTS}: everything that iterates that list treats its
 * entries as JSON Schema documents, and this is not one.
 */
export const MODELS_ARTIFACT = "builtin-models.json";

/** The committed bytes of {@link MODELS_ARTIFACT}. */
export const serialiseModels = (): string =>
  `${JSON.stringify({ builtinModels: BUILTIN_MODELS }, null, 2)}\n`;

/**
 * The built-in provider descriptors, as a fourth committed artifact — the same arrangement as
 * {@link MODELS_ARTIFACT} and for the same reason: `PROVIDERS` (`src/providers.ts`) is a data table
 * the Rust daemon also needs (it resolves default and mirror drivers from it, and advertises it on
 * `machine.providers.result`), and `crates/cadre-protocol/tests/providers_fresh.rs` compares the
 * hand-written Rust copy against these bytes.
 *
 * Serialised as an **array in {@link PROVIDER_IDS} order** rather than as the keyed record, so the
 * artifact's order is a decision rather than whatever key order the object literal happened to have.
 */
export const PROVIDERS_ARTIFACT = "providers.json";

/** The committed bytes of {@link PROVIDERS_ARTIFACT}. */
export const serialiseProviders = (): string =>
  `${JSON.stringify({ providers: PROVIDER_IDS.map((id) => PROVIDERS[id]) }, null, 2)}\n`;

/**
 * The built-in provider plugins' manifests, one file per vendor under this directory, which the
 * daemon embeds (`crates/cadred/src/plugins/builtin_providers.rs`). Generated from `PROVIDERS` by
 * `builtinProviderManifest`; see `src/provider-plugins.ts` for why they are not hand-written.
 */
export const PROVIDER_PLUGINS_DIR = "provider-plugins";

/** Each built-in provider plugin's file name and committed bytes, in `PROVIDER_IDS` order. */
export const serialiseProviderPlugins = (): Array<[file: string, bytes: string]> =>
  PROVIDER_IDS.map((vendor) => [`${vendor}.json`, `${JSON.stringify(builtinProviderManifest(vendor), null, 2)}\n`]);
