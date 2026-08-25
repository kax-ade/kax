import type { Vendor } from "@cadre/protocol";

/**
 * Which advertised ids name the **same model** — a display concern, and only a display concern.
 *
 * # Why this exists
 *
 * A real `claude 2.1.218` harvest returns `default`, `opus[1m]`, `sonnet`, `sonnet[1m]`, `haiku`,
 * `claude-opus-5[1m]`, and the daemon merges `BUILTIN_MODELS` under it whenever that harvest did
 * not succeed. Rendered one row per string, that is about eleven claude rows for about five models:
 * `sonnet` and `claude-sonnet-5` are one model under two spellings, and `sonnet` and `sonnet[1m]`
 * are one model under two *context windows*. Neither pair collides as a string, so nothing but a
 * table like this one can fold them together.
 *
 * # Why nothing here touches the wire
 *
 * **`MachineModel.id` is contractually "exactly what a spawn sends", and stays so.** An alias is a
 * *pointer*: Anthropic can repoint `sonnet` at the next Sonnet, while `claude-sonnet-5` is a
 * snapshot that never moves. Rewriting the pointer into the snapshot on the way to a spawn would
 * silently pin somebody who picked "Sonnet" to an old model — the opposite of what they asked for.
 * So the complete id is what a row is *called*, and the advertised string is what is *sent*.
 *
 * That is also why this module is in the client rather than in `@cadre/protocol`: the daemon and
 * the relay have no use for it, and putting a display table on the wire's side of the fence invites
 * exactly the rewrite the paragraph above rules out.
 */

/**
 * The 1M-context marker Claude's CLI appends to a model id — **a modifier, not a model**.
 *
 * The harvest is the evidence: the CLI offered `[1m]` siblings for `opus` and `sonnet` and **not**
 * for `haiku`, which matches Haiku 4.5 being a 200K-context model. So the suffix is not something a
 * client may append at will — `claude-haiku-4-5[1m]` would be an invented id — and the only sound
 * signal for "this model has one" is that the vendor named the sibling.
 */
export const LONG_CONTEXT_SUFFIX = "[1m]";

/**
 * The one id that is exempt from every rule here.
 *
 * `default` is not a model and never reaches a vendor: `draftSpawn.ts` drops the `model` key
 * entirely for it, so it means "let the agent use whatever it is configured for". It is never
 * resolved to a complete id, never given a suffix, and never folded into anything.
 */
export const DEFAULT_MODEL_ID = "default";

/**
 * Alias -> the complete id that names the same model, per vendor.
 *
 * **Display only** (see the module docs), and deliberately short: an entry here is a claim that two
 * strings are one model, which is only knowable by reading the vendor's own documentation. An alias
 * with no entry is left as it is, which renders a technical row rather than a wrong one.
 *
 * The three claude entries are the aliases its CLI actually returns, pointed at the ids
 * `BUILTIN_MODELS` holds for the same models. They inherit that table's review cadence: when the
 * floor is refreshed for a new generation, these move with it or they start naming the wrong
 * snapshot. Codex and gemini report no aliases at all, so they have no entries.
 */
export const MODEL_ALIASES: Record<Vendor, Readonly<Record<string, string>>> = {
  claude: {
    opus: "claude-opus-4-8",
    sonnet: "claude-sonnet-5",
    haiku: "claude-haiku-4-5",
  },
  codex: {},
  gemini: {},
};

/** An advertised id split into the model it names and whether it carried the 1M modifier. */
export interface ModelIdParts {
  base: string;
  longContext: boolean;
}

/** Strip the 1M modifier, if the id carries one. `default` is returned untouched. */
export function splitModifier(id: string): ModelIdParts {
  if (id !== DEFAULT_MODEL_ID && id.endsWith(LONG_CONTEXT_SUFFIX)) {
    return { base: id.slice(0, -LONG_CONTEXT_SUFFIX.length), longContext: true };
  }
  return { base: id, longContext: false };
}

/**
 * The complete id for a base id — the alias resolved where one is known, and the id itself where
 * it is not. Never `default`, which is exempt.
 */
export function completeModelId(vendor: Vendor, base: string): string {
  if (base === DEFAULT_MODEL_ID) return base;
  return MODEL_ALIASES[vendor][base] ?? base;
}

/**
 * The key two advertised ids share when they name the same model: the modifier stripped and the
 * alias resolved. This is what collapses `sonnet`, `sonnet[1m]` and `claude-sonnet-5` into one row.
 */
export function modelIdentity(vendor: Vendor, id: string): ModelIdParts & { identity: string } {
  const parts = splitModifier(id);
  return { ...parts, identity: completeModelId(vendor, parts.base) };
}
