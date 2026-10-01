import { z } from "zod";
import { ClientCommand } from "./commands.js";
import { DaemonEvent, type DaemonEventMsg } from "./events.js";
import {
  MachinePluginBroken,
  MachinePluginState,
  MachinePluginUnreadable,
  PluginContribution,
  PluginId,
  PluginManifest,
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
  const strict = DaemonEvent.safeParse(raw);
  if (strict.success) return strict.data;
  const repaired = repairRoster(raw);
  if (repaired === undefined) return null;
  const again = DaemonEvent.safeParse(repaired);
  return again.success ? again.data : null;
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
  // Carried forward rather than rebuilt: a reader that repaired this roster upstream said something
  // true about it, and a second reader has no business forgetting it. Each is re-validated, so a
  // malformed one cannot sink the event this repair is trying to save.
  if (Array.isArray(event.unreadable)) {
    for (const entry of event.unreadable) {
      const parsed = MachinePluginUnreadable.safeParse(entry);
      if (parsed.success) unreadable.push(parsed.data);
    }
  }
  for (const entry of event.plugins) {
    const read = readRosterEntry(entry);
    if (read.state !== undefined) plugins.push(read.state);
    // A loop, not `push(...read.unreadable)`: a spread passes every element as an argument, and a
    // manifest with enough unreadable arms exceeds the engine's argument limit and throws -- which
    // would cost the whole roster from inside the code meant to save it.
    for (const dropped of read.unreadable) unreadable.push(dropped);
  }
  const repaired: Record<string, unknown> = { ...event, plugins, unreadable };
  if (Array.isArray(event.broken)) repaired.broken = readBroken(event.broken);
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
function readBroken(entries: readonly unknown[]): MachinePluginBrokenMsg[] {
  const broken: MachinePluginBrokenMsg[] = [];
  for (const entry of entries) {
    const parsed = MachinePluginBroken.safeParse(entry);
    if (parsed.success) {
      broken.push(parsed.data);
      continue;
    }
    const record = asRecord(entry);
    if (record === undefined || typeof record.directory !== "string" || typeof record.reason !== "string") continue;
    const clamped = MachinePluginBroken.safeParse({
      directory: record.directory.slice(0, BROKEN_DIRECTORY_MAX),
      reason: record.reason.slice(0, BROKEN_REASON_MAX),
      ...(typeof record.category === "string" && record.category.length > 0 ? { category: record.category } : {}),
    });
    if (clamped.success) broken.push(clamped.data);
  }
  return broken;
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
  const whole = MachinePluginState.safeParse(raw);
  if (whole.success) return { state: whole.data, unreadable: [] };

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
      if (PluginContribution.safeParse(contribution).success) {
        kept.push(contribution);
        continue;
      }
      unreadableArms += 1;
      const reason = contributionKindOf(contribution) ?? "malformed-manifest";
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
      const repaired = MachinePluginState.safeParse({ ...entry, manifest: { ...manifest, contributions: kept } });
      if (repaired.success) return { state: repaired.data, unreadable: dropped };
    }
    // Every arm dropped: the package is gone, but each arm that could not be read is still named, so
    // a person sees *which* contributions went missing rather than only that the package did.
    if (unreadableArms > 0 && kept.length === 0) return { unreadable: dropped };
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
  const manifestReadable = PluginManifest.safeParse(entry.manifest).success;
  return { unreadable: [unreadableFor(identity, manifestReadable ? "other" : "malformed-manifest")] };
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
