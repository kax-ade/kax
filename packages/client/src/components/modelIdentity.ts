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
 * display grouping for ids a machine advertises.
 */
export const MODEL_ALIASES: Record<Vendor, Readonly<Record<string, string>>> = {
  // Moved into the provider catalogue (`@cadre/protocol`'s `PROVIDERS[vendor].models`) unchanged.
  claude: PROVIDERS.claude.models.aliases,
  codex: PROVIDERS.codex.models.aliases,
  gemini: PROVIDERS.gemini.models.aliases,
};

/**
 * Models with native 1M context need no variant selector. Claude Code's model-config docs
 * (2026-10-12) identify Opus 4.7+, Sonnet 5+, Fable 5+ and Haiku 5.5+ as native-1M models.
 * Aliases and gateway-specific ids remain unknown: their provider may pin an older model.
 */
export function hasNativeLongContext(vendor: Vendor, id: string): boolean {
  if (vendor !== "claude") return false;
  const match = /^claude-(opus|sonnet|fable|haiku)-(\d+)(?:-(\d{1,2}))?(?:-|$)/i.exec(splitModifier(id).base);
  if (match === null) return false;
  const [, family, majorText, minorText] = match;
  const major = Number(majorText);
  const minor = Number(minorText ?? 0);
  if (family.toLowerCase() === "opus") return major > 4 || (major === 4 && minor >= 7);
  if (family.toLowerCase() === "haiku") return major > 5 || (major === 5 && minor >= 5);
  return major >= 5;
}

/**
 * The advertised legacy 1M variant, when the model needs a separate variant at all.
 * Native-1M models and the default sentinel have no switch. CADRE never synthesizes a variant
 * from its built-in catalogue; older models must advertise the suffixed id themselves.
 */
export function longContextIdFor(vendor: Vendor, id: string, advertised: readonly string[]): string | undefined {
  if (vendor !== "claude" || id === DEFAULT_MODEL_ID || hasNativeLongContext(vendor, id)) return undefined;
  const parts = splitModifier(id);
  if (parts.longContext) return id;
  const sibling = `${id}${LONG_CONTEXT_SUFFIX}`;
  if (advertised.includes(sibling)) return sibling;
  return undefined;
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
  return { ...parts, longContext: parts.longContext && !hasNativeLongContext(vendor, id), identity: completeModelId(vendor, parts.base) };
}

/**
 * {@link modelIdentity} for an advertised row, **grouped by what the vendor says it runs** when it
 * says (`MachineModel.resolvedModel`): claude reports that `opus[1m]` is `claude-opus-5-5[1m]` today,
 * and that is the model an endpoint lists — where the alias table only knows what `opus` meant when
 * it was written. A snapshot date (`claude-haiku-4-5-20251001`) is dropped, because endpoints list
 * the undated id. Everything but the grouping key is still read off the advertised id.
 */
export function modelIdentityOf(vendor: Vendor, model: { id: string; resolvedModel?: string }): ModelIdParts & { identity: string } {
  const own = modelIdentity(vendor, model.id);
  if (model.resolvedModel === undefined || model.id === DEFAULT_MODEL_ID) return own;
  const resolved = splitModifier(model.resolvedModel).base.replace(/-\d{8}$/, "");
  return { ...own, identity: resolved };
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
