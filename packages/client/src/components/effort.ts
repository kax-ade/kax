import { Vendor } from "@cadre/protocol";

/**
 * Reasoning effort: the levels a picker offers, how a chosen one is stored, and what is sent.
 *
 * The level travels on each `session.input` (`SessionInput.effort`), and the daemon hands it to the
 * vendor just before that message's turn — so it is a "next message" setting like the model pill
 * beside it. What is stored here is a person's *choice*: per chat, and per vendor as the default a
 * new chat starts from.
 */

/** Handing the level back to the vendor: its model default and the user's own settings. */
export const DEFAULT_EFFORT = "default";

/** What the model row says about effort, as `MachineModel` carries it. */
export interface EffortSource {
  efforts?: readonly string[];
  defaultEffort?: string;
}

/**
 * The levels to offer for `model`, without `default` (which every picker lists first). Empty when
 * the model takes no effort, or when nothing has said which levels it takes — which hides the picker.
 *
 * Only ever the CLI's own word: CADRE ships no list of levels. A model the CLI did not list (one
 * only the endpoint named, or a custom id) is offered `cliLevels` — the levels the same CLI reported
 * for its default model — which is the vendor's answer for the model a turn would otherwise run.
 */
export function effortLevelsFor(
  vendor: Vendor | undefined,
  model: EffortSource | undefined,
  cliLevels?: readonly string[],
): readonly string[] {
  if (vendor === undefined) return [];
  return model?.efforts ?? cliLevels ?? [];
}

/**
 * The levels the CLI reported for its default model, for {@link effortLevelsFor}'s `cliLevels`: the
 * `default` row's, else the first row the CLI gave levels for (codex lists no `default` row).
 */
export function cliEffortLevels(options: readonly (EffortSource & { source?: string })[]): readonly string[] | undefined {
  return options.find((option) => option.source === "default" && option.efforts !== undefined)?.efforts
    ?? options.find((option) => option.efforts !== undefined && option.efforts.length > 0)?.efforts;
}

/** `ModelEffort`'s shape on the wire. */
export function isEffortWord(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
}

/** Only a catalog default that is an offered level can be selected on the dial. */
export function modelDefaultEffort(model: EffortSource | undefined): string | undefined {
  return model?.defaultEffort !== undefined && model.defaultEffort !== DEFAULT_EFFORT
    && (model.efforts === undefined || model.efforts.includes(model.defaultEffort)) ? model.defaultEffort : undefined;
}

/** The per-vendor choice a new chat starts from. Persisted with the rest of the settings. */
export type EffortByVendor = Partial<Record<Vendor, string>>;

/** A stored map, entry by entry: an unknown vendor or a word that is not a level costs that entry alone. */
export function loadEffortByVendor(raw: unknown): EffortByVendor {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: EffortByVendor = {};
  for (const vendor of Vendor.options) {
    const value = (raw as Record<string, unknown>)[vendor];
    if (isEffortWord(value)) out[vendor] = value;
  }
  return out;
}

/**
 * What a message carries, from what was chosen.
 *
 * Default resolves to the catalog's real default when available. Otherwise the sentinel
 * delegates to the provider's own default handling.
 */
export function effortToSend(choice: string | undefined, vendor: Vendor | undefined, model: EffortSource | undefined): string | undefined {
  if (choice === undefined) return undefined;
  const catalogDefault = modelDefaultEffort(model);
  if (choice === DEFAULT_EFFORT) return catalogDefault ?? choice;
  /*
    A level this model does not take (picked for another model) is not sent: the vendor would refuse
    the turn. Claude lowers an unsupported level itself when the model changes; a codex thread keeps
    an override, so it is put back at this model's own default where the machine says what that is.
  */
  if (model?.efforts !== undefined && !model.efforts.includes(choice)) return catalogDefault;
  return choice;
}

/** Whether `model` takes `level`. A model the machine has said nothing about is taken to. */
export function effortOffered(level: string, model: EffortSource | undefined): boolean {
  return level === DEFAULT_EFFORT || model?.efforts === undefined || model.efforts.includes(level);
}

/** The parts of the store {@link effortForMessage} reads, so it can be tested without one. */
export interface EffortState {
  sessions: ReadonlyMap<string, { vendor?: Vendor; model?: string; machineId?: string }>;
  machines: ReadonlyMap<string, { models?: readonly (EffortSource & { vendor: Vendor; id: string })[] }>;
  sessionEfforts: Readonly<Record<string, string>>;
  effortByVendor: EffortByVendor;
}

/**
 * What a message to `sessionId` carries: the chat's own pick, else its vendor's, resolved against
 * the model the session runs. `undefined` when nobody picked one, so the vendor keeps its own.
 */
export function effortForMessage(state: EffortState, sessionId: string): { choice: string; send: string | undefined } | undefined {
  const summary = state.sessions.get(sessionId);
  const vendor = summary?.vendor;
  const choice = state.sessionEfforts[sessionId] ?? (vendor === undefined ? undefined : state.effortByVendor[vendor]);
  if (choice === undefined) return undefined;
  const running = summary?.model;
  const models = summary?.machineId === undefined ? undefined : state.machines.get(summary.machineId)?.models;
  // The 1M form runs the same model, so its row answers for it.
  const base = running?.replace(/\[1m\]$/i, "");
  const model = models?.find((row) => row.vendor === vendor && (row.id === running || row.id === base));
  return { choice, send: effortToSend(choice, vendor, model) };
}

/** The levels either vendor ships today, which have names of their own in each language. */
const NAMED_LEVELS = ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
type NamedLevel = (typeof NAMED_LEVELS)[number];

/** The levels that have a sentence of their own. */
const DESCRIBED_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
type DescribedLevel = (typeof DESCRIBED_LEVELS)[number];

/** One sentence about what a level does, for the menu. A level this build does not know gets a generic one. */
export function effortDetail(
  level: string,
  t: (key: `spawn.effort.details.${DescribedLevel}` | "spawn.effort.unknownDetail") => string,
): string {
  return (DESCRIBED_LEVELS as readonly string[]).includes(level)
    ? t(`spawn.effort.details.${level as DescribedLevel}`)
    : t("spawn.effort.unknownDetail");
}

/** A level's name for a picker. A level this build has no name for is the vendor's word, capitalised. */
export function effortLabel(level: string, t: (key: `spawn.effort.levels.${NamedLevel}`) => string): string {
  if ((NAMED_LEVELS as readonly string[]).includes(level)) return t(`spawn.effort.levels.${level as NamedLevel}`);
  return level.charAt(0).toUpperCase() + level.slice(1);
}
