import { describe, it, expect, vi } from "vitest";
import { CLOSED_ENUM_SITES_FOR_TEST, decodeClientCommand, decodeDaemonEvent, decodeDaemonEventTolerant } from "./envelope.js";
import { DaemonEvent } from "./events.js";
import { MACHINE_PLUGINS_BROKEN_MAX, MACHINE_PLUGINS_UNREADABLE_MAX } from "./plugins.js";

describe("decodeClientCommand", () => {
  it("returns success for a valid command", () => {
    const r = decodeClientCommand({
      type: "session.input",
      sessionId: "s-1",
      userId: "u-1",
      text: "hi",
      clientMsgId: "c-1",
    });
    expect(r.success).toBe(true);
  });

  it("returns a failure result (does not throw) for junk", () => {
    const r = decodeClientCommand({ type: "bogus" });
    expect(r.success).toBe(false);
  });
});

describe("decodeDaemonEvent", () => {
  it("returns success for a valid event", () => {
    const r = decodeDaemonEvent({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "2026-06-07T10:00:00Z",
      event: { kind: "status", data: {} },
    });
    expect(r.success).toBe(true);
  });
});

const manifest = (over: Record<string, unknown> = {}) => ({
  id: "cadre.asset-studio",
  name: "Asset Studio",
  version: "1.0.0",
  engines: { cadre: "*" },
  permissions: [],
  contributions: [{ kind: "editor", id: "a.editor", title: "A", entry: "frame/a.html", scope: { min: "app", max: "app" } }],
  ...over,
});

/** One roster, encoded as it comes off the wire: the repair runs on parsed JSON, not on an object. */
const roster = (plugins: unknown[], rest: Record<string, unknown> = {}) =>
  JSON.parse(JSON.stringify({ type: "machine.plugins.result", machineId: "m-1", plugins, ...rest }));

const unreadableOf = (event: unknown) =>
  (event as { unreadable?: { pluginId?: string; name?: string; reason: string }[] }).unreadable ?? [];

const idsOf = (event: unknown) =>
  (event as { plugins: { manifest: { id: string } }[] }).plugins.map((plugin) => plugin.manifest.id);

/**
 * The roster is read **per entry**, and this is the whole point of `decodeDaemonEventTolerant`.
 *
 * A roster is a list of independently-authored packages, some installed by hand off the internet. A
 * closed union had made one unreadable arm cost every plugin on the machine -- the frame failed to
 * parse, the codec returned `null`, and the transport dropped it without a word. These cases are the
 * failure classes that can reach a client that way, and each one asserts the *same* shape: the
 * entries around it survive, and what was dropped is named.
 */
describe("decodeDaemonEventTolerant", () => {
  it("keeps every readable entry and names an entry whose contribution kind is unknown", () => {
    const event = decodeDaemonEventTolerant(roster([
      { manifest: manifest(), enabled: true },
      {
        manifest: manifest({
          id: "cadre.git",
          name: "Git",
          contributions: [{ kind: "editor", id: "g.editor", title: "G", entry: "frame/g.html", scope: { min: "app", max: "app" } }],
        }),
        enabled: true,
      },
      {
        manifest: manifest({
          id: "cadre.from-the-future",
          name: "From The Future",
          // The arm a newer build adds: this one is not in the union, so the package cannot be read.
          contributions: [{ kind: "timeline", id: "f.timeline", title: "F" }],
        }),
        enabled: true,
      },
    ]));

    expect(event).not.toBeNull();
    // Not a shorter list with nothing said: the two readable packages are there...
    expect(idsOf(event)).toEqual(["cadre.asset-studio", "cadre.git"]);
    // ...and the third is named, with the category that says a newer CADRE would read it.
    expect(unreadableOf(event)).toEqual([{ pluginId: "cadre.from-the-future", name: "From The Future", reason: "unknown-contribution" }]);
  });

  /**
   * A package that is otherwise fine keeps the contributions this build *does* know.
   *
   * The alternative -- drop the whole package -- would lose an editor pane because a plugin added a
   * section kind in a release the person has not taken yet, and that is the same over-reaction this
   * change exists to undo, one level down.
   */
  it("drops only the unreadable contribution, keeping the rest of that package", () => {
    const event = decodeDaemonEventTolerant(roster([
      {
        manifest: manifest({
          contributions: [
            { kind: "editor", id: "a.editor", title: "A", entry: "frame/a.html", scope: { min: "app", max: "app" } },
            { kind: "timeline", id: "a.timeline", title: "T" },
          ],
        }),
        enabled: true,
      },
    ]));

    expect(idsOf(event)).toEqual(["cadre.asset-studio"]);
    const kept = (event as { plugins: { manifest: { contributions: { kind: string }[] } }[] }).plugins[0].manifest.contributions;
    expect(kept.map((c) => c.kind)).toEqual(["editor"]);
    expect(unreadableOf(event)).toEqual([{ pluginId: "cadre.asset-studio", name: "Asset Studio", reason: "unknown-contribution" }]);
  });

  it("names an entry whose manifest is malformed, and keeps the entries beside it", () => {
    const event = decodeDaemonEventTolerant(roster([
      { manifest: manifest(), enabled: true },
      // Readable as JSON and refused as a manifest: `engines` is required, and the version is not semver.
      { manifest: manifest({ engines: undefined }), enabled: true },
      { manifest: manifest({ id: "cadre.bad-version", version: "not-a-version" }), enabled: true },
      { manifest: "not an object", enabled: true },
      { manifest: manifest({ id: "cadre.good-again" }), enabled: true },
    ]));

    expect(idsOf(event)).toEqual(["cadre.asset-studio", "cadre.good-again"]);
    // The three bad ones are all reported, none of them silently vanished. The first two carry the
    // identity their manifest got far enough to give; the third is not an object and cannot.
    expect(unreadableOf(event)).toEqual([
      { pluginId: "cadre.asset-studio", name: "Asset Studio", reason: "malformed-manifest" },
      { pluginId: "cadre.bad-version", name: "Asset Studio", reason: "malformed-manifest" },
      { reason: "malformed-manifest" },
    ]);
  });

  /**
   * The label has to name the document that actually failed, or it sends a person the wrong way.
   *
   * `malformed-manifest` renders as "this package's manifest could not be read", which is a claim
   * about a *document* -- and a card that says it about a manifest this reader just read fine is the
   * label lying about what happened. A missing `contributions` array is the manifest's defect; a
   * manifest that parses with every contribution in it readable leaves the **entry** around it as
   * the only thing that could have failed, and that is `other`.
   */
  it("names the document that failed: the manifest, or the entry around it", () => {
    const event = decodeDaemonEventTolerant(roster([
      // Parses as a manifest; the entry wrapper around it does not.
      { manifest: manifest(), enabled: "yes please" },
      // The manifest itself is not a manifest: no contributions array at all.
      { manifest: manifest({ contributions: undefined }), enabled: true },
      { manifest: manifest(), enabled: true },
    ]));

    expect(idsOf(event)).toEqual(["cadre.asset-studio"]);
    expect(unreadableOf(event)).toEqual([
      { pluginId: "cadre.asset-studio", name: "Asset Studio", reason: "other" },
      { pluginId: "cadre.asset-studio", name: "Asset Studio", reason: "malformed-manifest" },
    ]);
  });

  /**
   * `unknown-contribution` is for a kind, and only for a kind.
   *
   * A contribution with no `kind` at all is a manifest that forgot a required field, not one from a
   * newer build, and labelling it "your CADRE is too old" would send a person looking for an update
   * that is not the answer. A known kind that fails for some *other* reason is the same: the arm is
   * one this build has, so the package is broken.
   */
  it("reports a missing kind and a broken known arm as malformed, not as coming from the future", () => {
    const event = decodeDaemonEventTolerant(roster([
      {
        manifest: manifest({
          contributions: [
            { id: "a.nokind", title: "No kind" },
            { kind: "editor", id: "a.noentry", title: "No entry" },
          ],
        }),
        enabled: true,
      },
    ]));

    // Every contribution was dropped, so there is nothing left of the package to list -- and it is
    // named **once** per category, not once per arm: two broken arms are one fact about one package.
    expect(idsOf(event)).toEqual([]);
    expect(unreadableOf(event)).toEqual([
      { pluginId: "cadre.asset-studio", name: "Asset Studio", reason: "malformed-manifest" },
    ]);
  });

  /**
   * The daemon's `broken` list is read per entry as well, and this is a daemon-producible case.
   *
   * Its reason quotes the manifest's own words, so an over-long id can push one `broken` entry past
   * `reason`'s bound. Copied through unread, that one entry failed the re-parse and cost the whole
   * roster. It is clamped to the bound instead -- a refusal nobody can see is the defect this whole
   * change exists to fix -- and an entry that is no refusal at all is dropped.
   */
  it("clamps a daemon refusal that runs past its bound rather than losing the roster to it", () => {
    const event = decodeDaemonEventTolerant(roster(
      [{ manifest: manifest(), enabled: true }, { manifest: manifest({ id: "cadre.from-the-future", contributions: [{ kind: "timeline", id: "f.t", title: "F" }] }) }],
      { broken: [
        { directory: "huge/1.0.0", reason: `id ${"x".repeat(2_100)} is not a plugin id`, category: "malformed-manifest" },
        { directory: "fine/1.0.0", reason: "manifest.json could not be read" },
        { neither: "a directory nor a reason" },
      ] },
    ));

    expect(idsOf(event)).toEqual(["cadre.asset-studio"]);
    const broken = (event as { broken: { directory: string; reason: string; category?: string }[] }).broken;
    expect(broken.map((entry) => entry.directory)).toEqual(["huge/1.0.0", "fine/1.0.0"]);
    expect(broken[0]!.reason).toHaveLength(2_000);
    expect(broken[0]!.category).toBe("malformed-manifest");
    // The entry that was no refusal leaves a trace a person can see (#1123).
    expect(unreadableOf(event)).toContainEqual({ reason: "other" });
  });

  /**
   * **A dropped diagnosis row is never silent, and never multiplied** (#1123, #1118). Mirrors
   * `roster_tolerance.rs`'s `a_dropped_diagnosis_row_leaves_exactly_one_trace`, so both readers
   * leave the same roster behind for the next one.
   */
  it("leaves exactly one trace for any number of dropped diagnosis rows", () => {
    const future = { manifest: manifest({ id: "cadre.from-the-future", contributions: [{ kind: "timeline", id: "f.t", title: "F" }] }), enabled: true };
    const traces = (event: unknown) => unreadableOf(event).filter((row) => row.reason === "other" && row.pluginId === undefined).length;

    expect(traces(decodeDaemonEventTolerant(roster([future], { broken: [{ directory: "fine/1.0.0", reason: "unreadable manifest" }] })))).toBe(0);

    const missingReason = decodeDaemonEventTolerant(roster([future], { broken: [{ directory: "fine/1.0.0" }] }));
    expect((missingReason as { broken: unknown[] }).broken).toEqual([]);
    expect(traces(missingReason)).toBe(1);

    const flood = decodeDaemonEventTolerant(roster([future], {
      broken: new Array(100_000).fill(null),
      unreadable: new Array(100_000).fill(null),
    }));
    // The whole answer, not a count of one kind of row: the named diagnostic is kept beside the trace.
    expect((flood as { broken: unknown[] }).broken).toEqual([]);
    expect(unreadableOf(flood)).toEqual([
      { pluginId: "cadre.from-the-future", name: "Asset Studio", reason: "unknown-contribution" },
      { reason: "other" },
    ]);
  });

  /**
   * **`unreadable` is bounded, and what does not fit is folded into the trace** (#1118). Mirrors
   * `roster_tolerance.rs`'s `an_unreadable_list_past_its_bound_is_cut_and_says_so`. The repaired
   * roster must pass the *strict* schema, whose `.max()` is the same bound.
   */
  it("cuts an unreadable list at its bound and says so", () => {
    const packages = Array.from({ length: 500 }, (_, n) => ({
      manifest: manifest({ id: `cadre.future-${n}`, contributions: [{ kind: "timeline", id: "f.t", title: "F" }] }),
      enabled: true,
    }));
    const event = decodeDaemonEventTolerant(roster(packages));
    const rows = unreadableOf(event);

    expect(rows).toHaveLength(MACHINE_PLUGINS_UNREADABLE_MAX);
    expect(rows.slice(0, -1).every((row) => row.pluginId !== undefined && row.reason === "unknown-contribution")).toBe(true);
    expect(rows.at(-1)).toEqual({ reason: "other" });
    expect(DaemonEvent.safeParse(event).success).toBe(true);
  });

  it("keeps a list at exactly its bound untouched, and cuts one past it in order", () => {
    const carried = (count: number) => Array.from({ length: count }, (_, n) => ({ pluginId: `cadre.carried-${n}`, reason: "missing-file" }));
    const base = [{ manifest: manifest(), enabled: true }];

    const atBound = decodeDaemonEventTolerant(roster(base, { unreadable: carried(MACHINE_PLUGINS_UNREADABLE_MAX) }));
    expect(unreadableOf(atBound)).toEqual(carried(MACHINE_PLUGINS_UNREADABLE_MAX));

    const pastBound = decodeDaemonEventTolerant(roster(base, { unreadable: carried(MACHINE_PLUGINS_UNREADABLE_MAX + 1) }));
    expect(unreadableOf(pastBound)).toEqual([...carried(MACHINE_PLUGINS_UNREADABLE_MAX - 1), { reason: "other" }]);
  });

  /** #1196: `broken` is bounded exactly too. Mirrors `the_broken_bound_is_exact_and_the_kept_rows_keep_their_order`. */
  it("keeps a broken list at exactly its bound untouched, and cuts one past it in order", () => {
    const rows = (count: number) => Array.from({ length: count }, (_, n) => ({ directory: `pkg-${n}/1.0.0`, reason: "unreadable manifest" }));
    const base = [{ manifest: manifest(), enabled: true }];

    const atBound = decodeDaemonEventTolerant(roster(base, { broken: rows(MACHINE_PLUGINS_BROKEN_MAX) })) as { broken: unknown[] };
    expect(atBound.broken).toEqual(rows(MACHINE_PLUGINS_BROKEN_MAX));
    expect(unreadableOf(atBound)).toEqual([]);

    const pastBound = decodeDaemonEventTolerant(roster(base, { broken: rows(MACHINE_PLUGINS_BROKEN_MAX + 1) })) as { broken: unknown[] };
    expect(pastBound.broken).toEqual(rows(MACHINE_PLUGINS_BROKEN_MAX));
    expect(unreadableOf(pastBound)).toEqual([{ reason: "other" }]);
    expect(DaemonEvent.safeParse(pastBound).success).toBe(true);
  });

  /** The cap counts kept rows, not input rows (#1196 review). Mirrors `the_broken_cap_counts_kept_rows_not_input_rows`. */
  it("counts kept broken rows against the bound, not input rows", () => {
    const valid = Array.from({ length: MACHINE_PLUGINS_BROKEN_MAX + 1 }, (_, n) => ({ directory: `pkg-${n}/1.0.0`, reason: "unreadable manifest" }));
    const event = decodeDaemonEventTolerant(roster([], { broken: [null, { directory: "no-reason/1.0.0" }, ...valid] })) as { broken: unknown[] };

    expect(event.broken).toEqual(valid.slice(0, MACHINE_PLUGINS_BROKEN_MAX));
    expect(unreadableOf(event)).toEqual([{ reason: "other" }]);
  });

  it("cuts a carried list of valid rows at its bound too", () => {
    const carried = Array.from({ length: 1_000 }, (_, n) => ({ pluginId: `cadre.carried-${n}`, reason: "missing-file" }));
    const event = decodeDaemonEventTolerant(roster([{ manifest: manifest(), enabled: true }], { unreadable: carried }));

    expect(idsOf(event)).toEqual(["cadre.asset-studio"]);
    const rows = unreadableOf(event);
    expect(rows).toHaveLength(MACHINE_PLUGINS_UNREADABLE_MAX);
    expect(rows.at(-1)).toEqual({ reason: "other" });
  });

  it("leaves a trace for a dropped carried row on its own, with no broken list involved", () => {
    const event = decodeDaemonEventTolerant(roster([], { unreadable: [{ pluginId: "cadre.kept", reason: "missing-file" }, null] }));
    expect(unreadableOf(event)).toEqual([{ pluginId: "cadre.kept", reason: "missing-file" }, { reason: "other" }]);
  });

  /**
   * **The two readers drop the same carried rows, so a chain of them leaves one trace** (#1123
   * review). Same input and same complete answer as `roster_tolerance.rs`'s
   * `a_carried_row_the_next_reader_would_refuse_is_dropped_here_too`; when the Rust reader kept the
   * empty-`name` row, this reader dropped it on a second pass and added a second trace.
   */
  it("drops exactly the carried rows the Rust reader drops", () => {
    const event = decodeDaemonEventTolerant(roster([], {
      broken: [null],
      unreadable: [
        { name: "", reason: "missing-file" },
        { pluginId: "Not.A.Plugin", reason: "missing-file" },
        { pluginId: "cadre.kept", reason: "missing-file" },
      ],
    }));
    expect((event as { broken: unknown[] }).broken).toEqual([]);
    expect(unreadableOf(event)).toEqual([{ pluginId: "cadre.kept", reason: "missing-file" }, { reason: "other" }]);
    // And a second reader takes the first one's answer as it stands: one trace, not two.
    expect(decodeDaemonEventTolerant(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });

  /**
   * Entries are repaired, shapes are not -- the rule `plugins` already follows, applied to the two
   * diagnostic lists beside it. A `broken` or `unreadable` that is present and not an array is an
   * envelope this reader does not recognise, and swapping it for `[]` would invent a clean roster.
   */
  it("refuses a roster whose diagnostic lists are the wrong shape, rather than replacing them", () => {
    const future = { manifest: manifest({ id: "cadre.from-the-future", contributions: [{ kind: "timeline", id: "f.t", title: "F" }] }), enabled: true };
    for (const field of ["unreadable", "broken"]) {
      for (const value of ["bad", 7, { not: "a list" }, null]) {
        expect(decodeDaemonEventTolerant(roster([future], { [field]: value })), `${field}: ${JSON.stringify(value)}`).toBeNull();
      }
    }
  });

  /**
   * One document must not be able to make the reader throw. A spread into `push` passes every
   * element as an argument, so enough unreadable arms in one manifest exceeded the engine's argument
   * limit -- a `RangeError` inside the code meant to save the roster. And one category per entry
   * keeps the diagnostic list bounded by the number of *packages*, not arms.
   */
  it("reads a manifest with a vast number of unreadable arms without throwing, naming it once", () => {
    const flood = Array.from({ length: 200_000 }, () => null);
    const event = decodeDaemonEventTolerant(roster([
      { manifest: manifest({ id: "cadre.flood", contributions: [...flood, { kind: "editor", id: "a.e", title: "A", entry: "frame/a.html", scope: { min: "app", max: "app" } }] }), enabled: true },
      { manifest: manifest(), enabled: true },
    ]));

    expect(idsOf(event)).toEqual(["cadre.flood", "cadre.asset-studio"]);
    expect(unreadableOf(event)).toEqual([{ pluginId: "cadre.flood", name: "Asset Studio", reason: "malformed-manifest" }]);
  });

  it("repairs a refused container when its parser exceeds the argument limit", () => {
    const parse = vi.spyOn(DaemonEvent, "safeParse").mockImplementationOnce(() => { throw new RangeError("Maximum call stack size exceeded"); });
    try {
      expect(idsOf(decodeDaemonEventTolerant(roster([{ manifest: manifest(), enabled: true }])))).toEqual(["cadre.asset-studio"]);
    } finally { parse.mockRestore(); }
  });

  it("does not conceal a container parser exception of another type", () => {
    const failure = new TypeError("Unexpected parser failure");
    const parse = vi.spyOn(DaemonEvent, "safeParse").mockImplementationOnce(() => { throw failure; });
    try {
      expect(() => decodeDaemonEventTolerant(roster([{ manifest: manifest(), enabled: true }]))).toThrow(failure);
    } finally { parse.mockRestore(); }
  });

  it("names an entirely unreadable flooded manifest while keeping its readable neighbour", () => {
    const event = decodeDaemonEventTolerant(roster([
      { manifest: manifest({ id: "cadre.flood", contributions: Array.from({ length: 200_000 }, () => null) }), enabled: true },
      { manifest: manifest(), enabled: true },
    ]));

    expect(idsOf(event)).toEqual(["cadre.asset-studio"]);
    expect(unreadableOf(event)).toEqual([{ pluginId: "cadre.flood", name: "Asset Studio", reason: "malformed-manifest" }]);
  });

  it("still refuses a malformed envelope after repairing flooded contributions", () => {
    const event = roster([
      { manifest: manifest({ contributions: [...Array.from({ length: 200_000 }, () => null), manifest().contributions[0]] }), enabled: true },
    ]);
    event.machineId = 42;

    expect(decodeDaemonEventTolerant(event)).toBeNull();
  });

  it("repairs a contribution with a flooded nested methods list without losing its sibling", () => {
    const event = decodeDaemonEventTolerant(roster([
      { manifest: manifest({ contributions: [
        { kind: "service", id: "a.service", name: "A", methods: Array.from({ length: 200_000 }, () => null), scope: { min: "app", max: "app" } },
        manifest().contributions[0],
      ] }), enabled: true },
    ]));

    expect(idsOf(event)).toEqual(["cadre.asset-studio"]);
    expect(event).toMatchObject({plugins:[{manifest:{contributions:[manifest().contributions[0]]}}]});
    expect(unreadableOf(event)).toEqual([{ pluginId: "cadre.asset-studio", name: "Asset Studio", reason: "malformed-manifest" }]);
  });

  /**
   * The repair does not turn the frame boundary into a guess.
   *
   * A reader that accepted "something usable in whatever arrived" would be inventing an event, and
   * `client.ts` depends on a frame that does not decode being *dropped*. Only a roster the schema
   * already recognizes as a roster is repaired; everything else still answers `null`.
   */
  it("still refuses a malformed envelope whole", () => {
    // A known event with a field the schema refuses: not a roster, so nothing to repair.
    expect(decodeDaemonEventTolerant({ type: "session.event", sessionId: "s-1", seq: 0 })).toBeNull();
    // The roster's own envelope, broken: `plugins` is required and is not an array.
    expect(decodeDaemonEventTolerant({ type: "machine.plugins.result", machineId: "m-1" })).toBeNull();
    expect(decodeDaemonEventTolerant({ type: "machine.plugins.result", machineId: "m-1", plugins: "not an array" })).toBeNull();
    // An unknown event type is still refused, and junk that is not an object is still refused.
    expect(decodeDaemonEventTolerant({ type: "from.the.future" })).toBeNull();
    expect(decodeDaemonEventTolerant("nonsense")).toBeNull();
    expect(decodeDaemonEventTolerant(null)).toBeNull();
  });

  it("answers exactly what the strict decoder answers when the roster is readable", () => {
    const raw = roster([{ manifest: manifest(), enabled: true }]);
    const strict = decodeDaemonEvent(raw);
    expect(decodeDaemonEventTolerant(raw)).toEqual(strict.success ? strict.data : null);
  });

  /**
   * A reader upstream that already dropped something is not forgotten by one downstream.
   *
   * The field is carried by whichever side repaired the roster, and a second repair runs on the
   * result of the first whenever the frame crosses another hop. Rebuilding `unreadable` from only
   * the entries this pass dropped would quietly erase what the earlier one said.
   */
  it("carries forward an `unreadable` list a reader upstream already wrote", () => {
    const event = decodeDaemonEventTolerant(roster(
      [{ manifest: manifest(), enabled: true }, { manifest: manifest({ id: "cadre.from-the-future", contributions: [{ kind: "timeline", id: "f.t", title: "F" }] }) }],
      { unreadable: [{ pluginId: "cadre.earlier", reason: "missing-file" }] },
    ));

    expect(unreadableOf(event)).toEqual([
      { pluginId: "cadre.earlier", reason: "missing-file" },
      { pluginId: "cadre.from-the-future", name: "Asset Studio", reason: "unknown-contribution" },
    ]);
  });
});

/**
 * `#1119`: a **known** arm whose *member* comes from a newer build is `unknown-contribution`, not a
 * malformed manifest.
 *
 * The label is what the Store renders — "Made for a newer version of CADRE — update to read this
 * package" against "this package is broken" — so the wrong one sends an author looking for a typo in
 * a document that has none. Each closed enum a contribution arm or a manifest can carry is driven at
 * least once, on an arm that **actually declares the field**: `icon` is on `panelSection`/`panelView`
 * and not on `editor`, and an unknown *key* is stripped rather than refused, so an `icon` on an
 * editor would be accepted and prove nothing.
 */
/** The bundled Zero theme's own contribution: a theme every build reads, used as a base. */
const ZERO_THEME: Record<string, unknown> = {"kind": "theme", "id": "cadre.zero-theme.zero", "name": "Gear Zero", "radius": "12px", "density": "comfortable", "light": {"bg": "#f0eee9", "surface": "#ffffff", "fg": "#1a1a1a", "muted": "#6a6a6a", "border": "#1a1a1a", "accent": "#2368c4", "accentFg": "#ffffff", "ok": "#1e7b48", "warn": "#8a6400", "err": "#b8323d"}, "dark": {"bg": "#1a1a1a", "surface": "#262626", "fg": "#f0eee9", "muted": "#a3a3a3", "border": "#e5e2da", "accent": "#5b9cf0", "accentFg": "#1a1a1a", "ok": "#4fc07f", "warn": "#e6b422", "err": "#ff7b86"}, "fonts": {"display": "Space Grotesk", "body": "Space Grotesk", "mono": "Space Mono"}, "surface": {"borderWidth": "2px", "popShadow": "4px"}};

describe("a newer member of a closed enum is reported as coming from the future", () => {
  const newerMembers: [string, Record<string, unknown>][] = [
    // On an editor, the arm `frame` was built for.
    ["an unknown frame", { kind: "editor", id: "n.frame", title: "N", scope: { min: "app", max: "app" }, entry: "frame/n.html", frame: "webview2" }],
    ["an unknown glyph", { kind: "panelView", id: "n.glyph", title: "N", icon: { glyph: "hologram", tone: "slate" }, scope: { min: "app", max: "app" }, entry: "frame/n.html" }],
    ["an unknown tone", { kind: "panelView", id: "n.tone", title: "N", icon: { glyph: "canvas", tone: "chartreuse" }, scope: { min: "app", max: "app" }, entry: "frame/n.html" }],
    ["an unknown panel", { kind: "panelSection", id: "n.panel", title: "N", panel: "overview", scope: { min: "session", max: "session" }, entry: "frame/n.html" }],
    ["an unknown sizeHint", { kind: "panelSection", id: "n.size", title: "N", panel: "summary", sizeHint: "cosy", scope: { min: "session", max: "session" }, entry: "frame/n.html" }],
    ["an unknown scope level", { kind: "editor", id: "n.scope", title: "N", scope: { min: "machine", max: "universe" }, entry: "frame/n.html" }],
    ["an unknown runtime", { kind: "service", id: "n.service", name: "N", runtime: "deno", scope: { min: "app", max: "app" } }],
    // A **complete** theme -- the bundled Zero palette -- with only its density from the future. An
    // earlier version used `light: {}`, which is broken on any build, and so encoded the very defect
    // this case exists to rule out.
    ["an unknown density", { ...ZERO_THEME, id: "n.theme", density: "airy" }],
    // The two an array carries, and the reason `CLOSED_ENUM_LIST_FIELDS` exists: `methods` is a list
    // of objects, so a path-based walk cannot reach the `access` inside one.
    ["an unknown service method access", { kind: "service", id: "n.svc", name: "N", scope: { min: "app", max: "app" }, runtime: "node", methods: [{ name: "m", access: "admin" }] }],
  ];

  for (const [what, contribution] of newerMembers) {
    it(`reports ${what} as unknown-contribution`, () => {
      const event = decodeDaemonEventTolerant(roster([
        { manifest: manifest({ contributions: [contribution] }), enabled: true },
      ]));
      expect(unreadableOf(event).map((entry) => entry.reason)).toEqual(["unknown-contribution"]);
    });
  }

  it("reports an unknown setting kind as unknown-contribution, through the whole-entry path", () => {
    // `settings` is the **manifest's** list, and `kind` is a closed *inline* enum with no schema of
    // its own -- so this is the case `MANIFEST_CLOSED_ENUM_LIST_FIELDS` exists for, and it goes
    // through the whole-entry path for the same reason `permissions` does.
    const event = decodeDaemonEventTolerant(roster([
      { manifest: manifest({ settings: [{ key: "k", kind: "radio", label: "L" }] }), enabled: true },
    ]));
    expect(unreadableOf(event).map((entry) => entry.reason)).toEqual(["unknown-contribution"]);
  });

  it("reports an unknown permission as unknown-contribution, through the whole-entry path", () => {
    /*
      `permissions` is the **manifest's** field, so this one never reaches the contribution walk: the
      entry fails to parse, and the question is why. This is the review's own first example.
    */
    const event = decodeDaemonEventTolerant(roster([
      { manifest: manifest({ permissions: ["network", "teleport"] }), enabled: true },
    ]));
    expect(unreadableOf(event).map((entry) => entry.reason)).toEqual(["unknown-contribution"]);
  });
});

/**
 * The other half of `#1119`, and the half a careless fix would break: a document this build *does*
 * read, and this one breaks, stays `malformed-manifest`.
 *
 * Each case is one way the distinction could be lost. A person reading the "update CADRE" label goes
 * looking for an update; if the document simply has a typo, that label is a wild goose chase, which
 * is the defect in the other direction.
 */
describe("a genuinely broken document stays malformed", () => {
  const broken: [string, Record<string, unknown>][] = [
    ["a required field absent", { kind: "editor", id: "b.noentry", title: "N", scope: { min: "app", max: "app" } }],
    ["a field of the wrong type", { kind: "editor", id: "b.title", title: 42, scope: { min: "app", max: "app" }, entry: "frame/b.html" }],
    ["a closed-enum field of the wrong type", { kind: "editor", id: "b.frame", title: "N", frame: 7, scope: { min: "app", max: "app" }, entry: "frame/b.html" }],
    ["a scope that is not an object", { kind: "editor", id: "b.scope", title: "N", scope: "session", entry: "frame/b.html" }],
    // The list tables must not turn a wrong *shape* into "from the future" either: a `methods` that
    // is not an array is this build's document to reject.
    ["a list field that is not a list", { kind: "service", id: "b.methods", name: "N", scope: { min: "app", max: "app" }, runtime: "node", methods: "nope" }],
  ];

  for (const [what, contribution] of broken) {
    it(`reports ${what} as malformed-manifest`, () => {
      const event = decodeDaemonEventTolerant(roster([
        { manifest: manifest({ contributions: [contribution] }), enabled: true },
      ]));
      expect(unreadableOf(event).map((entry) => entry.reason)).toEqual(["malformed-manifest"]);
    });
  }

  it("reports an unknown kind as unknown-contribution, decided before anything else", () => {
    // The case the original rule was written for, kept beside the new ones so a fix that widened the
    // classification cannot lose it.
    const event = decodeDaemonEventTolerant(roster([
      { manifest: manifest({ contributions: [{ kind: "timeline", id: "f.t", title: "T" }] }), enabled: true },
    ]));
    expect(unreadableOf(event).map((entry) => entry.reason)).toEqual(["unknown-contribution"]);
  });

  it("reports an entry that is not an object as other, and a manifest that is not one as malformed", () => {
    /*
      Two shapes that are neither: an **entry** that is not an object has no manifest to have failed,
      so the label is the reader's `other`; an entry whose `manifest` is not an object is a manifest
      that could not be read, which stays `malformed-manifest`. Different sentences about different
      documents, and the second is the one a fix for `#1119` could most easily swallow.
    */
    const notAnEntry = decodeDaemonEventTolerant(roster(["not an object"]));
    expect(unreadableOf(notAnEntry).map((entry) => entry.reason)).toEqual(["other"]);

    const notAManifest = decodeDaemonEventTolerant(roster([{ manifest: "not an object", enabled: true }]));
    expect(unreadableOf(notAManifest).map((entry) => entry.reason)).toEqual(["malformed-manifest"]);
  });
});

/**
 * The cases an independent review of this fix found, each a way the first version relabelled a
 * genuinely broken document as one from the future. The classification is now a counterfactual —
 * substitute a known member for each unknown one and parse again — and these are what hold it there.
 */
describe("a newer member never excuses a broken document", () => {
  const editor = (over: Record<string, unknown>) => ({ kind: "editor", id: "x", title: "T", scope: { min: "app", max: "app" }, entry: "frame/x.html", ...over });
  const reasons = (manifestValue: unknown) =>
    unreadableOf(decodeDaemonEventTolerant(roster([{ manifest: manifestValue, enabled: true }]))).map((entry) => entry.reason);

  it("does not relabel a wrong container type at an enum site", () => {
    // Only a *string* is ever substituted, so a list where a name belongs, or a name where a list
    // belongs, survives the substitution and the document stays this build's to reject.
    expect(reasons(manifest({ contributions: [editor({ frame: ["webview2"] })] }))).toEqual(["malformed-manifest"]);
    expect(reasons(manifest({ permissions: "teleport" }))).toEqual(["malformed-manifest"]);
    expect(reasons(manifest({ permissions: [42, "teleport"] }))).toEqual(["malformed-manifest"]);
  });

  it("does not let a newer member mask an independent defect", () => {
    // A missing `title` is broken on every build, `frame: "webview2"` or not.
    const { title: _title, ...noTitle } = editor({ frame: "webview2" });
    expect(reasons(manifest({ contributions: [noTitle] }))).toEqual(["malformed-manifest"]);
    // A manifest missing `engines` is not rescued by a newer permission beside it.
    const { engines: _engines, ...noEngines } = manifest({ permissions: ["teleport"] });
    expect(reasons(noEngines)).toEqual(["malformed-manifest"]);
  });

  it("only consults the fields an arm declares", () => {
    // `density` is a theme's field. On an editor it is an unknown key zod strips, so it cannot
    // excuse the `title: 42` that is actually wrong.
    expect(reasons(manifest({ contributions: [editor({ title: 42, density: "airy" })] }))).toEqual(["malformed-manifest"]);
  });
});

/**
 * The fence on the site table: every closed enum a contribution arm or the manifest declares, as the
 * **emitted artifact** sees it, is in `CLOSED_ENUM_SITES_FOR_TEST` — and nothing else is. A field
 * added to an arm without a site here would otherwise be a quiet `malformed-manifest` again.
 */
describe("the closed-enum site table matches the artifact", () => {
  it("names exactly the closed enums each arm and the manifest declare", async () => {
    const { readFileSync } = await import("node:fs");
    const artifact = JSON.parse(readFileSync(new URL("../schema/generated/protocol.schema.json", import.meta.url), "utf8")) as {
      $defs: Record<string, { enum?: unknown[]; "x-open-enum"?: unknown; type?: string; items?: unknown; properties?: Record<string, unknown>; $ref?: string; const?: unknown }>;
    };
    const defs = artifact.$defs;
    const sitesOf = (node: unknown, path: string[], out: string[], seen: Set<string>): void => {
      const ref = (node as { $ref?: string } | undefined)?.$ref;
      if (typeof ref === "string") {
        const name = ref.split("/").pop()!;
        const def = defs[name];
        if (def?.enum !== undefined) { if (def["x-open-enum"] === undefined) out.push(path.join(".")); return; }
        if (def === undefined || seen.has(name)) return;
        sitesOf(def, path, out, new Set([...seen, name]));
        return;
      }
      const shape = node as { enum?: unknown[]; type?: string; items?: unknown; properties?: Record<string, unknown> } | undefined;
      if (shape === undefined) return;
      if (shape.enum !== undefined) { out.push(path.join(".")); return; }
      if (shape.type === "array") { sitesOf(shape.items, [...path, "*"], out, seen); return; }
      for (const [key, child] of Object.entries(shape.properties ?? {})) sitesOf(child, [...path, key], out, seen);
    };
    const expected = (def: string, skip: (path: string) => boolean = () => false) => {
      const out: string[] = [];
      sitesOf(defs[def], [], out, new Set());
      return out.filter((path) => !skip(path)).sort();
    };
    const listed = (sites: readonly (readonly [readonly string[], unknown, string?])[]) => sites.map(([path]) => path.join(".")).sort();

    const arms = CLOSED_ENUM_SITES_FOR_TEST.arms;
    const kinds: Record<string, string> = {
      editor: "PluginContributionEditor", widget: "PluginContributionWidget", theme: "PluginContributionTheme",
      service: "PluginContributionService", panelSection: "PluginContributionPanelSection", panelView: "PluginContributionPanelView",
    };
    expect(Object.keys(arms).sort()).toEqual(Object.keys(kinds).sort());
    for (const [kind, def] of Object.entries(kinds)) {
      // `kind` is a single-member literal, not an enum a newer build extends.
      expect(listed(arms[kind]!), kind).toEqual(expected(def, (path) => path === "kind"));
    }
    // The manifest's own sites only: contributions are covered per arm above.
    expect(listed(CLOSED_ENUM_SITES_FOR_TEST.manifest)).toEqual(expected("PluginManifest", (path) => path.startsWith("contributions")));
  });
});

/** The second review round's cases: the manifest level, and a kind that names a prototype member. */
describe("the whole-manifest label", () => {
  const editor = { kind: "editor", id: "e", title: "E", scope: { min: "app", max: "app" }, entry: "frame/e.html" };
  const reasons = (manifestValue: unknown) =>
    unreadableOf(decodeDaemonEventTolerant(roster([{ manifest: manifestValue, enabled: true }]))).map((entry) => entry.reason);

  it("survives a kind that names an Object.prototype member, rather than throwing", () => {
    // `kind` is the manifest's string. A plain table lookup answered `constructor` with a function
    // and threw -- inside the decoder that exists to keep one manifest from taking the roster.
    for (const kind of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(() => reasons(manifest({ permissions: ["teleport"], contributions: [editor, { kind }] })), kind).not.toThrow();
      expect(reasons(manifest({ contributions: [editor, { kind }] })), kind).toEqual(["unknown-contribution"]);
    }
  });

  it("does not let arms that are only newer excuse a manifest that is broken on its own", () => {
    // Every arm dropped, each only from the future -- but the manifest around them is missing
    // `engines`, which no build accepts.
    const { engines: _engines, ...noEngines } = manifest({ contributions: [{ ...editor, frame: "webview2" }] });
    expect(reasons(noEngines)).toEqual(["malformed-manifest"]);
    expect(reasons(manifest({ permissions: 42, contributions: [{ ...editor, frame: "webview2" }] }))).toEqual(["malformed-manifest"]);
    // The same arm in a sound manifest is still one from the future.
    expect(reasons(manifest({ contributions: [{ ...editor, frame: "webview2" }] }))).toEqual(["unknown-contribution"]);
  });

  it("counts a newer kind and a newer member together as one newer package", () => {
    // A newer permission beside an arm of a newer kind: both are newness, neither is a defect.
    expect(reasons(manifest({ permissions: ["teleport"], contributions: [editor, { kind: "timeline", id: "t", title: "T" }] })))
      .toEqual(["unknown-contribution"]);
  });
});
