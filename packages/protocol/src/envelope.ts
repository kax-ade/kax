import { z } from "./zod.js";
import { ClientCommand } from "./commands.js";
import { DaemonEvent, type DaemonEventMsg } from "./events.js";
import {
  MACHINE_PLUGINS_BROKEN_MAX,
  MACHINE_PLUGINS_UNREADABLE_MAX,
  MachinePluginBroken,
  MachinePluginState,
  MachinePluginUnreadable,
  PluginContribution,
  PluginFrameKind,
  PluginHookKind,
  PluginIconGlyph,
  PluginIconTone,
  PluginId,
  PluginManifest,
  PluginPanelId,
  PluginPermission,
  PluginScopeLevel,
  PluginSectionSizeHint,
  PluginServiceAccess,
  PluginServiceLifecycle,
  PluginServiceRuntime,
  PluginSettingField,
  PluginThemeDensity,
  type MachinePluginBrokenMsg,
  type MachinePluginStateMsg,
  type MachinePluginUnreadableMsg,
  type PluginUnreadableReasonMsg,
} from "./plugins.js";

export const decodeClientCommand = (raw: unknown) =>
  ClientCommand.safeParse(raw);

export const decodeDaemonEvent = (raw: unknown) =>
  DaemonEvent.safeParse(raw);

/**
 * The `kind` of every arm `PluginContribution` declares, read off the union rather than kept in a
 * list beside it. A hand-written list is one more thing that can disagree with the schema, and the
 * disagreement would be silent: a kind dropped from the list is reported as a *malformed* package
 * instead of as one from a newer build, which is the one distinction `unknown-contribution` exists
 * to draw.
 */
const CONTRIBUTION_KINDS: ReadonlySet<string> = new Set(
  PluginContribution.options.flatMap((arm) =>
    arm instanceof z.ZodObject && arm.shape.kind instanceof z.ZodLiteral
      ? [String(arm.shape.kind.value)]
      : [],
  ),
);

/**
 * Read a daemon event, repairing a plugin roster **per entry** instead of refusing the list.
 *
 * # Why this exists
 *
 * `PluginContribution` is a closed `z.discriminatedUnion` on `kind`, and it sits inside
 * `PluginManifest.contributions` inside `MachinePluginState[]` inside `MachinePluginsResult`. A
 * `z.discriminatedUnion` that meets a `kind` it does not have is a **hard parse failure**, not an
 * inert object, so one arm from a newer build took the *whole* roster: `machine.plugins.result`
 * failed to parse, the frame codec turned that into `null`, and the transport dropped the frame in
 * silence (`packages/transport/src/client.ts`). Every plugin on that machine vanished from the
 * Store rather than one section failing to render. Measured, not assumed -- `plugins.test.ts`
 * pinned it as the closed-union policy working as designed.
 *
 * The policy is right about the *wire* and wrong about the *roster*. A roster is a list of
 * independently-authored packages, some of them installed by a person off the internet, and a
 * protocol that lets one bad manifest take out every plugin on a machine is a protocol whose
 * failure mode is proportional to how many plugins someone has. So the list degrades:
 *
 * - an entry that reads is kept, byte for byte;
 * - an entry whose **contribution** does not read loses that contribution and keeps the rest;
 * - an entry that does not read at all is dropped, and named.
 *
 * and every drop is reported in `MachinePluginsResult.unreadable` with a category, so the Store can
 * say what went missing rather than quietly showing a shorter list.
 *
 * # What it deliberately does *not* tolerate
 *
 * A genuinely malformed **envelope** is still refused whole, and so is a roster whose `plugins` is
 * not an array. This is a repair of the *entries* of a list the schema already recognises, not a
 * general "find something usable in whatever arrived" -- a reader that accepted an event with no
 * recognizable shape would be guessing, and the frame boundary's contract (`a frame that does not
 * decode is dropped, not raised`) depends on there being a shape to check against.
 *
 * The repaired event is re-parsed through `DaemonEvent` before it is returned, so a caller still
 * gets a value of exactly the type `decodeDaemonEvent` answers with. Nothing here widens the wire;
 * `unreadable` is a field of `MachinePluginsResult` like every other.
 */
export function decodeDaemonEventTolerant(raw: unknown): DaemonEventMsg | null {
  const strict = readContainer(DaemonEvent, raw);
  if (strict !== undefined) return strict;
  const repaired = repairRoster(raw);
  if (repaired === undefined) return null;
  return readContainer(DaemonEvent, repaired) ?? null;
}

/**
 * Zod's object parser spreads nested issues into `push`; enough invalid array entries exceed
 * the engine's argument limit before `safeParse` can return a failure. Treat that range failure
 * like a refused container so the roster can still be repaired per entry. This does not accept
 * unchecked data: repaired entries and the final envelope must still parse successfully.
 */
function readContainer<T>(schema: z.ZodType<T>, raw: unknown): T | undefined {
  try {
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/** The roster, with every entry this build can read, plus what it could not. `undefined` = not a roster to repair. */
function repairRoster(raw: unknown): unknown | undefined {
  const event = asRecord(raw);
  if (event === undefined || event.type !== "machine.plugins.result") return undefined;
  if (!Array.isArray(event.plugins)) return undefined;
  /*
    The two diagnostic lists are repaired **per entry, never per shape** -- the same rule as
    `plugins`. A present `broken` or `unreadable` that is not an array is an envelope this reader
    does not recognise, and replacing it with `[]` would be inventing a clean roster out of a
    malformed one; absent is fine, and means none.
  */
  if (event.broken !== undefined && !Array.isArray(event.broken)) return undefined;
  if (event.unreadable !== undefined && !Array.isArray(event.unreadable)) return undefined;

  const plugins: MachinePluginStateMsg[] = [];
  const unreadable: MachinePluginUnreadableMsg[] = [];
  // Whether a diagnosis row was too malformed to keep, or did not fit; see the trace row below.
  let undescribed = false;
  /*
    Kept while there is room, folded into the trace once there is not (#1118). One slot is always
    left for that trace, so a repaired roster never exceeds `MACHINE_PLUGINS_UNREADABLE_MAX`; and the
    cap is on what is *built* -- a long list of `null` entries stops costing a row each at the bound.
  */
  const keep = (row: MachinePluginUnreadableMsg) => {
    if (unreadable.length < MACHINE_PLUGINS_UNREADABLE_MAX - 1) unreadable.push(row);
    else undescribed = true;
  };
  // Carried forward rather than rebuilt: a reader that repaired this roster upstream said something
  // true about it, and a second reader has no business forgetting it. Each is re-validated, so a
  // malformed one cannot sink the event this repair is trying to save.
  if (Array.isArray(event.unreadable)) {
    for (const entry of event.unreadable) {
      const parsed = MachinePluginUnreadable.safeParse(entry);
      if (parsed.success) keep(parsed.data);
      else undescribed = true;
    }
  }
  for (const entry of event.plugins) {
    const read = readRosterEntry(entry);
    if (read.state !== undefined) plugins.push(read.state);
    // A loop, not `push(...read.unreadable)`: a spread passes every element as an argument, and a
    // manifest with enough unreadable arms exceeds the engine's argument limit and throws -- which
    // would cost the whole roster from inside the code meant to save it.
    for (const dropped of read.unreadable) keep(dropped);
  }
  const repaired: Record<string, unknown> = { ...event, plugins, unreadable };
  if (Array.isArray(event.broken)) {
    const read = readBroken(event.broken);
    repaired.broken = read.broken;
    if (read.dropped) undescribed = true;
  }
  /*
    **A row too malformed to show still leaves a trace** (#1123). Dropping it is defensible -- there
    is nothing in it to render -- but dropping it silently is the one thing this repair exists to
    prevent: "Not loaded" would be short and nothing would say so. One row with no id, no name and
    `other` stands for every such drop, the card the type describes as "something on this machine
    could not be read". **One, not one per drop**: a roster of a hundred thousand `null`s must not be
    a hundred thousand rows built from two bytes each (#1118). Mirrored in `frame.rs`.
  */
  if (undescribed) unreadable.push({ reason: "other" });
  return repaired;
}

/**
 * The daemon's own refusals, kept per entry.
 *
 * Copied through unread, one `broken` entry the schema refuses fails the re-parse and costs the
 * whole roster -- and the daemon can produce one: its reason quotes the manifest's own words (an
 * over-long id, say), which can run past `reason`'s bound. Such an entry is **clamped** to the
 * bounds rather than dropped, because a refusal nobody can see is the defect this file exists to
 * fix; an entry that is not a refusal at all (no directory, no reason) is dropped, since there is
 * nothing in it to show. A category this build does not know is kept -- the enum is open.
 */
function readBroken(entries: readonly unknown[]): { broken: MachinePluginBrokenMsg[]; dropped: boolean } {
  const broken: MachinePluginBrokenMsg[] = [];
  // Whether an entry was no refusal at all, so the caller can leave a trace (#1123).
  let dropped = false;
  for (const entry of entries) {
    // Bounded (#1196): past the bound a row is not read at all, only noted for the trace.
    if (broken.length >= MACHINE_PLUGINS_BROKEN_MAX) {
      dropped = true;
      break;
    }
    const parsed = MachinePluginBroken.safeParse(entry);
    if (parsed.success) {
      broken.push(parsed.data);
      continue;
    }
    const record = asRecord(entry);
    if (record === undefined || typeof record.directory !== "string" || typeof record.reason !== "string") {
      dropped = true;
      continue;
    }
    const clamped = MachinePluginBroken.safeParse({
      directory: record.directory.slice(0, BROKEN_DIRECTORY_MAX),
      reason: record.reason.slice(0, BROKEN_REASON_MAX),
      ...(typeof record.category === "string" && record.category.length > 0 ? { category: record.category } : {}),
    });
    if (clamped.success) broken.push(clamped.data);
    else dropped = true;
  }
  return { broken, dropped };
}

/** `MachinePluginBroken`'s own bounds, which a clamped entry has to land inside. */
const BROKEN_DIRECTORY_MAX = 4096;
const BROKEN_REASON_MAX = 2000;

/**
 * One entry, read as far as it will go.
 *
 * The contribution walk is the part that makes a *third-party* package safe to have installed: the
 * alternative to dropping an arm this build does not know is dropping the package, and the
 * alternative to that is what this replaces -- dropping everyone's.
 */
function readRosterEntry(raw: unknown): { state?: MachinePluginStateMsg; unreadable: MachinePluginUnreadableMsg[] } {
  const whole = readContainer(MachinePluginState, raw);
  if (whole !== undefined) return { state: whole, unreadable: [] };

  const entry = asRecord(raw);
  // Not an object at all: there is no manifest to have failed, so `malformed-manifest` would be a
  // claim this reader cannot make. `other` is the honest label and the card shows the name it has.
  if (entry === undefined) return { unreadable: [unreadableFor({}, "other")] };

  const identity = identityOf(entry);
  const manifest = asRecord(entry.manifest);
  const contributions = manifest?.contributions;
  if (manifest !== undefined && Array.isArray(contributions)) {
    const kept: unknown[] = [];
    const dropped: MachinePluginUnreadableMsg[] = [];
    // One diagnostic per **category** for this entry, not one per arm: the card names the package and
    // says why, and a manifest with a hundred thousand unreadable arms would otherwise send a hundred
    // thousand identical rows -- unbounded work and an unbounded list, from one document.
    const seen = new Set<string>();
    let unreadableArms = 0;
    for (const contribution of contributions) {
      if (readContainer(PluginContribution, contribution) !== undefined) {
        kept.push(contribution);
        continue;
      }
      unreadableArms += 1;
      const reason = contributionReason(contribution);
      if (seen.has(reason)) continue;
      seen.add(reason);
      dropped.push(unreadableFor(identity, reason));
    }
    /*
      Only when something was actually dropped, and only when something is left. A manifest that
      fails with every contribution readable fails for a reason this repair does not address, and
      re-parsing it would say nothing new; a manifest whose **entire** contribution list was
      dropped has nothing left to serve, so it is reported rather than listed as a package with no
      contributions and nothing to open.
    */
    if (unreadableArms > 0 && kept.length > 0) {
      const repaired = readContainer(MachinePluginState, { ...entry, manifest: { ...manifest, contributions: kept } });
      if (repaired !== undefined) return { state: repaired, unreadable: dropped };
    }
    // Every arm dropped: the package is gone, but each arm that could not be read is still named, so
    // a person sees *which* contributions went missing rather than only that the package did.
    if (unreadableArms > 0 && kept.length === 0) {
      return manifestShellReads(manifest) ? { unreadable: dropped } : { unreadable: [unreadableFor(identity, "malformed-manifest")] };
    }
  }
  /*
    Nothing was repaired, so the entry is refused whole and the label has to say *which* document
    failed -- asked of the schema rather than guessed from what the object happens to have. A
    `manifest` that does not parse as a `PluginManifest` is the manifest's own defect; one that
    parses, with every contribution in it readable, leaves the entry wrapper as the only thing that
    could have failed. Reporting the first as `other` would send a person looking for a newer CADRE
    over a manifest that is simply missing a field, and reporting the second as `malformed-manifest`
    would have the card claim this reader could not read a document it just did.
  */
  /*
    **Asked in three steps, and the middle one is `#1119`.** A manifest that does not parse may have
    failed because it is *newer* rather than because it is broken, and the two are told apart by
    whether it reads once every unknown closed-enum member is swapped for a known one. `permissions`
    is the case that matters in practice: it is the manifest's own field, so the contribution walk
    above never sees it, and a package declaring a permission from a newer build was reported as a
    malformed manifest.
  */
  const manifestValue = entry.manifest;
  if (readContainer(PluginManifest, manifestValue) !== undefined) {
    return { unreadable: [unreadableFor(identity, "other")] };
  }
  return {
    unreadable: [
      unreadableFor(identity, manifestIsFromANewerBuild(manifestValue) ? "unknown-contribution" : "malformed-manifest"),
    ],
  };
}

/**
 * The `kind` a contribution claims, when it claims one this build does not have. `undefined` for a
 * kind that *is* known (so the failure is something else about the arm) and for a contribution with
 * no kind at all -- a manifest that forgot the field is malformed, not from the future, and saying
 * "a newer CADRE would read this" would send a person looking for an update that is not the answer.
 */
function contributionKindOf(raw: unknown): "unknown-contribution" | undefined {
  const kind = asRecord(raw)?.kind;
  return typeof kind === "string" && !CONTRIBUTION_KINDS.has(kind) ? "unknown-contribution" : undefined;
}

/**
 * One place a closed enum sits: a path of object keys, where `"*"` means "each entry of this list",
 * and the schema whose members this build knows.
 */
type EnumSite = readonly [path: readonly string[], schema: z.ZodEnum, standIn?: string];

/**
 * Every closed enum a contribution arm declares, **by kind**.
 *
 * Keyed by kind because a field means something only on an arm that declares it: `density` beside
 * an `editor` is an unknown key zod strips, not a newer member, and consulting it there would let
 * an unrelated extra relabel a genuinely broken editor. The paths were read from the emitted
 * artifact's six arm `$defs` and `envelope.test.ts` holds this table to them, so a field added to
 * an arm and not here is a failing test rather than a quiet `malformed-manifest`.
 *
 * The schemas are the fields' own, so the *members* cannot drift; only the paths are written down.
 * An `openEnum` field does not belong here: its unknown value parses, so it never reaches this.
 */
const ARM_ENUM_SITES: Readonly<Record<string, readonly EnumSite[]>> = {
  editor: [[["scope", "min"], PluginScopeLevel], [["scope", "max"], PluginScopeLevel, "session"], [["frame"], PluginFrameKind]],
  widget: [[["scope", "min"], PluginScopeLevel], [["scope", "max"], PluginScopeLevel, "session"]],
  theme: [[["density"], PluginThemeDensity]],
  service: [
    [["scope", "min"], PluginScopeLevel], [["scope", "max"], PluginScopeLevel, "session"],
    [["runtime"], PluginServiceRuntime], [["lifecycle"], PluginServiceLifecycle],
    [["methods", "*", "access"], PluginServiceAccess],
    // `write`, not the enum's first member: a tool whose access this build cannot read is one that
    // asks before it runs, never one that runs unasked.
    [["tools", "*", "access"], PluginServiceAccess, "write"],
  ],
  panelSection: [
    [["panel"], PluginPanelId], [["icon", "glyph"], PluginIconGlyph], [["icon", "tone"], PluginIconTone],
    [["sizeHint"], PluginSectionSizeHint], [["scope", "min"], PluginScopeLevel], [["scope", "max"], PluginScopeLevel, "session"],
  ],
  panelView: [
    [["icon", "glyph"], PluginIconGlyph], [["icon", "tone"], PluginIconTone],
    [["scope", "min"], PluginScopeLevel], [["scope", "max"], PluginScopeLevel, "session"],
  ],
};

/**
 * The manifest's own closed enums. `permissions` is the review's first example and is the
 * **manifest's** field, so the contribution walk never sees it; `settings[].kind` is an inline enum
 * with no schema of its own, read off the field it belongs to.
 */
const MANIFEST_ENUM_SITES: readonly EnumSite[] = [
  [["permissions", "*"], PluginPermission],
  [["hooks", "*"], PluginHookKind],
  [["settings", "*", "kind"], PluginSettingField.shape.kind],
  [["icon", "glyph"], PluginIconGlyph],
  [["icon", "tone"], PluginIconTone],
];

/**
 * The sites for an arm's `kind`, or `undefined` for a kind this build has none for.
 *
 * **An own-property lookup, and it is not tidiness.** `kind` is the manifest's string, so a plain
 * `ARM_ENUM_SITES[kind]` answers `"constructor"` or `"toString"` with a function off the prototype,
 * and iterating that throws -- inside the decoder whose whole job is to keep one hostile manifest
 * from taking the roster with it. Found by an independent review of this change.
 */
function armSites(raw: unknown): readonly EnumSite[] | undefined {
  const kind = asRecord(raw)?.kind;
  return typeof kind === "string" && Object.prototype.hasOwnProperty.call(ARM_ENUM_SITES, kind) ? ARM_ENUM_SITES[kind] : undefined;
}

/** Exported for the fence in `envelope.test.ts`, which holds both tables to the emitted artifact. */
export const CLOSED_ENUM_SITES_FOR_TEST = { arms: ARM_ENUM_SITES, manifest: MANIFEST_ENUM_SITES };

/**
 * Why an arm this build could not parse is unreadable: `unknown-contribution` for one a newer build
 * would read, `malformed-manifest` for one this build reads and this document breaks (`#1119`).
 *
 * It used to be `contributionKindOf(...) ?? "malformed-manifest"`, so a manifest whose `kind` is
 * readable but whose `frame`, `icon.glyph`, `density` or `panel` names a member from a newer build
 * was labelled "this package is broken" where "update CADRE to read this package" is the honest
 * label, and its author went looking for a typo that is not there.
 *
 * # The test is a counterfactual, not a search
 *
 * "Does the arm contain a string this build does not know" is the wrong question, and the first
 * version of this fix asked it: an editor missing its `title` *and* carrying `frame: "webview2"`
 * was relabelled as coming from the future, when it is broken whichever build reads it. So the
 * question is asked the only way that isolates the cause: **replace each unknown member with one
 * this build knows, and parse again.** If the arm then reads, the newer members were the whole of
 * what was wrong and a newer build would read it as written. If it still does not, something else
 * is broken and `malformed-manifest` stands. Nothing is ever *accepted* on the strength of the
 * substituted document; it decides a label for a package that is dropped either way.
 */
function contributionReason(raw: unknown): PluginUnreadableReasonMsg {
  // The `kind` first, and on its own: a contribution with no kind at all is a manifest that forgot a
  // required field, not one from the future.
  const fromKind = contributionKindOf(raw);
  if (fromKind !== undefined) return fromKind;
  const sites = armSites(raw);
  if (sites === undefined) return "malformed-manifest";
  const repaired = withKnownMembers(raw, sites);
  return repaired !== undefined && readContainer(PluginContribution, repaired) !== undefined ? "unknown-contribution" : "malformed-manifest";
}

/**
 * The same question for a whole manifest: would it read if everything from a newer build were set
 * aside -- an arm whose `kind` this build lacks, and every unknown member at a closed-enum site?
 *
 * Both kinds of newness count together, because they are one fact about the package: a newer
 * permission beside an arm of a newer kind is still one newer package, and treating either as a
 * defect relabels it "broken". What none of this rescues is a defect no build would accept -- a
 * missing `engines`, a `permissions` that is not a list -- so that still reads as malformed.
 */
function manifestIsFromANewerBuild(raw: unknown): boolean {
  const manifest = asRecord(raw);
  if (manifest === undefined) return false;
  let changed = false;
  let next: Record<string, unknown> = manifest;
  if (Array.isArray(manifest.contributions)) {
    const contributions: unknown[] = [];
    for (const contribution of manifest.contributions) {
      if (contributionKindOf(contribution) !== undefined) {
        changed = true;
        continue;
      }
      const sites = armSites(contribution);
      const repaired = sites === undefined ? undefined : withKnownMembers(contribution, sites);
      if (repaired !== undefined) changed = true;
      contributions.push(repaired ?? contribution);
    }
    next = { ...manifest, contributions };
  }
  const repaired = withKnownMembers(next, MANIFEST_ENUM_SITES);
  if (repaired !== undefined) changed = true;
  return changed && readContainer(PluginManifest, repaired ?? next) !== undefined;
}

/**
 * Whether the manifest reads **apart from its contributions**, with its own newer members set aside.
 *
 * The question the every-arm-dropped branch has to ask before it reports per-arm reasons: an arm
 * that is only from the future does not excuse a manifest missing its `engines`, and without this
 * the early return labelled such a package "update CADRE" on the strength of its arms alone.
 */
function manifestShellReads(manifest: Record<string, unknown>): boolean {
  const shell = { ...manifest, contributions: [] };
  return readContainer(PluginManifest, withKnownMembers(shell, MANIFEST_ENUM_SITES) ?? shell) !== undefined;
}

/**
 * `raw` with every unknown member at `sites` replaced by a known one, or `undefined` when there was
 * none to replace (so the caller does not re-parse a document it already knows fails).
 *
 * Only a **string** is ever replaced. A wrong type at an enum site (`frame: ["webview2"]`,
 * `permissions: "teleport"`, a `42` in the permission list) is left exactly as it is, so the
 * re-parse fails on it and the document stays malformed.
 */
function withKnownMembers(raw: unknown, sites: readonly EnumSite[]): unknown | undefined {
  let changed = false;
  let out = raw;
  for (const [path, schema, standIn] of sites) {
    out = replaceAt(out, path, (value) => {
      if (typeof value !== "string" || schema.safeParse(value).success) return value;
      changed = true;
      // The first member, except where a cross-field rule needs another: `scope.max` stands in as
      // the deepest level so `min <= max` cannot fail on the substitute rather than on the document.
      return standIn ?? schema.options[0];
    });
  }
  return changed ? out : undefined;
}

/** A copy of `node` with `replace` applied at `path`; a path that does not resolve changes nothing. */
function replaceAt(node: unknown, path: readonly string[], replace: (value: unknown) => unknown): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return replace(node);
  if (head === "*") return Array.isArray(node) ? node.map((item) => replaceAt(item, rest, replace)) : node;
  const record = asRecord(node);
  if (record === undefined || !(head in record)) return node;
  return { ...record, [head]: replaceAt(record[head], rest, replace) };
}

/** A dropped entry's id and name, when the manifest got far enough to have them. */
function identityOf(entry: Record<string, unknown>): Partial<Pick<MachinePluginUnreadableMsg, "pluginId" | "name">> {
  const manifest = asRecord(entry.manifest);
  if (manifest === undefined) return {};
  const identity: Partial<Pick<MachinePluginUnreadableMsg, "pluginId" | "name">> = {};
  const id = PluginId.safeParse(manifest.id);
  if (id.success) identity.pluginId = id.data;
  const name = z.string().min(1).max(200).safeParse(manifest.name);
  if (name.success) identity.name = name.data;
  return identity;
}

/**
 * A `MachinePluginUnreadable`, or the bare category if even the scraped identity will not validate.
 *
 * The fallback is the point: this runs on a document that already failed to parse, so every field
 * in `identity` was read out of something the schema refused, and letting one of them through
 * unvalidated would fail the *re-parse* and cost the whole roster again -- the failure this function
 * exists to prevent, reintroduced by its own error path.
 */
function unreadableFor(
  identity: Partial<Pick<MachinePluginUnreadableMsg, "pluginId" | "name">>,
  reason: PluginUnreadableReasonMsg,
): MachinePluginUnreadableMsg {
  const parsed = MachinePluginUnreadable.safeParse({ ...identity, reason });
  return parsed.success ? parsed.data : { reason };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
