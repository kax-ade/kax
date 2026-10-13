import { PROVIDERS, type Vendor } from "@cadre/protocol";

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
 *
 * # It is a hypothesis now, not an answer
 *
 * **Every entry here is wrong on at least one real endpoint**, which is the correction #454 makes.
 * `GET {ANTHROPIC_BASE_URL}/v1/models` on this machine, measured 2026-08-25, named twenty-two models
 * of which two were claude's — `claude-fable-5` and `claude-opus-5` — and **none** of the three
 * targets below. A live spawn agreed: `claude-fable-5` answered, `claude-opus-4-8` and `sonnet` were
 * both refused as "may not exist or you may not have access". The vendor's own prose was wrong the
 * same way, describing `opus[1m]` as "Opus 4.8 with 1M context" against an endpoint that serves no
 * 4.8 at all.
 *
 * So this table no longer *names* anything on its own. {@link nameModel} will only spell an alias out
 * as a complete id when an endpoint's own list contains that id — the table proposes, the endpoint
 * confirms, and where there is no endpoint list the row is called by the string that will be sent.
 * That subsumes the narrower fix of scoping the table to profiles with no base URL override: an
 * endpoint that has answered is better evidence than a guess about which endpoints are proxies.
 *
 * It stays because two things still need it, and neither is a naming claim: the fold that collapses
 * `sonnet`, `sonnet[1m]` and `claude-sonnet-5` into one row ({@link modelIdentity}), and the
 * documentation of {@link LONG_CONTEXT_FLOOR}, which is what keeps the 1M switch alive on a machine
 * whose harvest failed.
 */
export const MODEL_ALIASES: Record<Vendor, Readonly<Record<string, string>>> = {
  // Moved into the provider catalogue (`@cadre/protocol`'s `PROVIDERS[vendor].models`) unchanged.
  claude: PROVIDERS.claude.models.aliases,
  codex: PROVIDERS.codex.models.aliases,
  gemini: PROVIDERS.gemini.models.aliases,
};

/**
 * The models CADRE's **own floor** claims a 1M variant for — the fallback signal, and only the
 * fallback.
 *
 * # Why a table is needed at all
 *
 * The sound signal is the vendor's: `[1m]` is a modifier the CLI either offers a sibling for or does
 * not, so "this model has one" is a thing to be *read* rather than guessed. But `BUILTIN_MODELS` is a
 * flat list of ids with no siblings in it — a machine whose harvest failed advertises
 * `claude-sonnet-5` and nothing beside it — and on exactly those machines the switch would disappear
 * for want of a sibling that only a successful harvest could have produced.
 *
 * # Why these two ids and no others
 *
 * Because these are the two the harvest corroborates. A live `claude 2.1.218` on 2026-08-25 offered
 * `opus[1m]` and `sonnet[1m]` and **no** `haiku[1m]`, and {@link MODEL_ALIASES} points those aliases
 * at `claude-opus-4-8` and `claude-sonnet-5` — so each entry here is a floor id the vendor has been
 * observed to serve a 1M sibling for. `claude-fable-5` and `claude-sonnet-4-6` are absent because
 * nothing has been observed about them, and an entry added on a hunch is precisely the invented id
 * this feature exists to avoid.
 *
 * It inherits `BUILTIN_MODELS`' review cadence for the same reason {@link MODEL_ALIASES} does: when
 * the floor is refreshed for a new generation, these move with it or they claim a variant of a model
 * nobody ships any more. Costs one dead row in a menu, exactly as a retired floor id does.
 *
 * # What it cannot tell apart, stated rather than implied
 *
 * An independent review pressed on the one case this gets wrong: an advertised `claude-sonnet-5`
 * with no sibling beside it is *usually* the floor showing through a harvest that failed, and could
 * in principle be a **successful** harvest that named the complete id and declined to offer a 1M
 * form - in which case the fallback contradicts the vendor. Nothing in the advertisement
 * distinguishes them: `MachineModelHarvest` is the field that would, and it is deliberately absent
 * from the three advertisement messages (see `MachineModelsField`), so reading it here would be a
 * protocol and daemon change for a case nobody has observed - the measured harvest returns *aliases*
 * (`sonnet`, `opus`), which is why the alias table exists at all.
 *
 * It is left as it is because the failure is bounded and already understood: a wrong id here
 * degrades exactly as a stale floor id does - the spawn is accepted and the turn fails with the
 * vendor's own "may not exist" - and the switch beside the picker turns it off in one click. That
 * cost is what buys a 1M switch on every machine whose harvest has not succeeded, which is the
 * common case and the one the floor exists for.
 *
 * **Deliberately not a field on `BuiltinModel`.** That table is emitted as
 * `schema/generated/builtin-models.json` and byte-compared against a hand-mirrored Rust copy, so a
 * new key would be a protocol artifact change and a `crates/` edit for a fact **only the GUI reads** —
 * the daemon does not choose models. So the capability claim lives beside the alias table that has
 * the same shape and the same review cadence, in the one module that knows `[1m]` exists.
 */
export const LONG_CONTEXT_FLOOR: Record<Vendor, readonly string[]> = {
  // Moved into the provider catalogue (`@cadre/protocol`'s `PROVIDERS[vendor].models`) unchanged.
  claude: PROVIDERS.claude.models.longContext,
  codex: PROVIDERS.codex.models.longContext,
  gemini: PROVIDERS.gemini.models.longContext,
};

/**
 * The id to send to run `id` with a 1M context window, or `undefined` when nothing says one exists.
 *
 * **The one place a `[1m]` suffix is ever produced.** Every surface that offers the switch asks this,
 * so "which models can take the modifier" has a single answer that cannot drift between the composer
 * that starts a chat and the one that switches a live session.
 *
 * Four rules, in the order they are applied:
 *
 * 1. **`default` is exempt.** It is CADRE's sentinel rather than a model — `draftSpawn.ts` drops the
 *    `model` key entirely for it — so there is no id to modify and `default[1m]` means nothing.
 * 2. **An id that already carries the modifier is its own answer.** `claude-opus-5[1m]` is what the
 *    local CLI reports as a custom model; it *is* the 1M form, and appending anything to it would
 *    invent a second one.
 * 3. **The vendor's own sibling wins.** If `<id>[1m]` is among the strings the machine advertised,
 *    that string is evidence, and it is what gets sent — verbatim, per #408's rule that a spawn sends
 *    what the source advertised rather than what a client resolved it to.
 * 4. **{@link LONG_CONTEXT_FLOOR} is the fallback, and only for its own ids.** It answers for a model
 *    *only the floor knows*. It deliberately does not resolve aliases first: a vendor that advertised
 *    `opus` without `opus[1m]` has said what siblings it has, and a table that overrode that answer
 *    would send an id the vendor had just declined to offer.
 */
export function longContextIdFor(vendor: Vendor, id: string, advertised: readonly string[]): string | undefined {
  if (id === DEFAULT_MODEL_ID) return undefined;
  const parts = splitModifier(id);
  if (parts.longContext) return id;
  const sibling = `${id}${LONG_CONTEXT_SUFFIX}`;
  if (advertised.includes(sibling)) return sibling;
  return LONG_CONTEXT_FLOOR[vendor].includes(id) ? sibling : undefined;
}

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
 *
 * **A grouping key, not a name.** It is the one remaining use of {@link MODEL_ALIASES} that survives
 * being wrong: two strings folded into one row when they were really two models costs a menu entry,
 * where a row *called* by an id the endpoint refuses costs a turn. What a row is called is
 * {@link nameModel}'s answer.
 */
export function modelIdentity(vendor: Vendor, id: string): ModelIdParts & { identity: string } {
  const parts = splitModifier(id);
  return { ...parts, identity: completeModelId(vendor, parts.base) };
}

/**
 * What a row may truthfully call one advertised model id, given what an endpoint has said.
 *
 * Nothing here is a validity claim in either direction, and it deliberately reads as a report about
 * a *list* rather than a prediction about a turn: `set_model` answers success for an id no vendor
 * serves, and an aggregating proxy may route one it never advertised. See
 * `machine.providers.models.notValidated`, whose wording this follows.
 */
export interface ModelNaming {
  /**
   * The advertised string — **exactly what a spawn sends**, so it is true whatever else is known and
   * whatever else is unknown. This is the one field that is always populated.
   */
  id: string;
  /**
   * A complete id the endpoint's own list contains, when one names this row's model.
   *
   * Only ever a string that came back from `GET {base}/v1/models`, which is why it can be shown as
   * the model's real id rather than as a guess about one.
   */
  confirmed?: string;
  /**
   * The endpoint answered, and nothing it named matches this row.
   *
   * Surfaced rather than hidden. It is the shape of the reported defect — an advertised id that
   * cannot run — and it is also the ordinary state of an alias, because `/v1/models` lists complete
   * ids and `opus` is a pointer the CLI resolves elsewhere. Copy must therefore say *"the endpoint
   * did not list this"* and never *"this will be refused"*.
   */
  unlisted?: true;
}

/**
 * **The trust ordering, in one function**, so no surface can invent its own.
 *
 * Four rungs, most trustworthy first, and each is applied only when the one above it cannot answer:
 *
 * 1. **The advertised string.** It is what `modelArgs` sends, so it cannot be wrong about the thing a
 *    user is choosing. It is always the `id` of the answer, and #409's rule that the wire carries
 *    what the machine advertised is untouched by anything here.
 * 2. **The endpoint's own list** — `ProviderProfile.models`, filled by `machine.providers.discover`
 *    (#453). The only source that knows what will actually run, so it is the only one allowed to add
 *    a complete id. The modifier is stripped before the lookup, because `[1m]` is a context window
 *    rather than a model and no endpoint lists it.
 * 3. **{@link MODEL_ALIASES}, and only as a proposal.** Where the endpoint lists the id the table
 *    points at, the two agree and the complete id is reported. Where it does not, the table is simply
 *    not believed — `opus` stays `opus`.
 * 4. **Nothing.** With no endpoint list at all the row is called by rung 1 alone. That is the whole
 *    correction: a name that says less is better than one that is confidently wrong.
 *
 * `default` is exempt from every rung, as it is from every other rule in this module: it never
 * reaches a vendor, so no endpoint can list it and `unlisted` about it would be a false accusation.
 *
 * `served === undefined` means **nobody has asked**, and an empty array means the endpoint answered
 * with nothing. They are different facts and are kept apart: the first says a row cannot be checked,
 * the second says it was checked and did not appear.
 */
export function nameModel(vendor: Vendor, id: string, served: readonly string[] | undefined): ModelNaming {
  if (id === DEFAULT_MODEL_ID) return { id };
  if (served === undefined) return { id };
  const { base } = splitModifier(id);
  if (served.includes(base)) return { id, confirmed: base };
  const proposed = MODEL_ALIASES[vendor][base];
  if (proposed !== undefined && served.includes(proposed)) return { id, confirmed: proposed };
  return { id, unlisted: true };
}
