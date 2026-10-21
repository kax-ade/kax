import type { Vendor } from "@cadre/protocol";
import { DEFAULT_MODEL_ID } from "./modelIdentity.js";
import type { ModelOption } from "./useAvailableModels.js";

/**
 * **The model family an id names, as far as its spelling says** (#1373).
 *
 * An aggregating proxy serves Claude, GPT, Gemini, DeepSeek and Kimi ids on one endpoint, and when
 * it translates, every one of them is usable from either engine. So the spelling is not a verdict
 * and nothing is hidden by it; it only sorts a model menu into groups, so a person can see which
 * entries are another vendor's before picking one.
 *
 * The twin of `model_family` in `crates/cadred/src/models.rs`, which orders the daemon's list by the
 * same rules. Both are tested against one table, `packages/protocol/fixtures/model-families.json`,
 * so the GUI's groups and the daemon's order cannot drift apart. `codex` is OpenAI's family: it is
 * the engine those ids are native to. `undefined` is *unrecognised*, not "some other vendor".
 */
export function modelFamily(id: string): Vendor | undefined {
  const lower = id.toLowerCase();
  const segments = lower.split("/");
  let last = segments[segments.length - 1] ?? lower;
  // Bedrock spells the namespace with a dot (`openai.gpt-oss-120b-1:0`); the model part is classified.
  if (last.startsWith("openai.")) last = last.slice("openai.".length);
  const startsWord = (word: string): boolean => {
    if (!last.startsWith(word)) return false;
    const rest = last.slice(word.length);
    return rest === "" || /^[-._:@0-9]/.test(rest);
  };
  if (lower.includes("claude") || ["opus", "sonnet", "haiku"].some(startsWord)) return "claude";
  // `o3`, `o4-mini`, `o3:online`: `o`, at least one digit, then nothing or a separator.
  if (/^o\d+(?:$|[-._:@])/.test(last) || ["gpt", "chatgpt", "codex"].some((prefix) => last.startsWith(prefix))) {
    return "codex";
  }
  if (lower.includes("gemini")) return "gemini";
  return undefined;
}

/** The vendors a menu groups by, in the order the *other* groups follow the engine's own. */
const FAMILY_ORDER: readonly Vendor[] = ["claude", "codex", "gemini"];

/**
 * Which family a menu row belongs to.
 *
 * The CLI's own rows and CADRE's `default` are the engine's own by definition — the CLI only ever
 * lists its own models, and its aliases (`opusplan`, `sonnet[1m]`) are not all spelled like one. An
 * endpoint's row and an id a person added are read by their spelling.
 */
export function optionFamily(option: ModelOption, vendor: Vendor): Vendor | undefined {
  if (option.source === "default" || option.id === DEFAULT_MODEL_ID || option.sourceTag === "cli") return vendor;
  return modelFamily(option.id);
}

/** One labelled section of a model menu. `family` undefined is the unrecognised rest. */
export interface ModelOptionGroup {
  family: Vendor | undefined;
  options: ModelOption[];
}

/**
 * **A model menu in sections**: the engine's own models first, then each other vendor's, then the
 * ids the spelling does not name — in the menu's own order within each.
 *
 * One section when every row is the engine's own, which is how a menu on a vendor's own endpoint
 * reads, so it renders as the flat list it always was.
 */
export function groupModelOptions(options: readonly ModelOption[], vendor: Vendor): ModelOptionGroup[] {
  const order: (Vendor | undefined)[] = [vendor, ...FAMILY_ORDER.filter((family) => family !== vendor), undefined];
  const byFamily = new Map<Vendor | undefined, ModelOption[]>();
  for (const option of options) {
    const family = optionFamily(option, vendor);
    const list = byFamily.get(family);
    if (list === undefined) byFamily.set(family, [option]);
    else list.push(option);
  }
  return order
    .filter((family) => byFamily.has(family))
    .map((family) => ({ family, options: byFamily.get(family) ?? [] }));
}
