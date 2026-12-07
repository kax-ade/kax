import { z } from "./zod.js";
import { PLUGIN_SCOPE_LEVELS } from "./plugin-anchors.js";
import { openEnum } from "./open-enum.js";
import { MachineId, RequestId, SessionId, Timestamp } from "./primitives.js";
import { ProviderDescriptor } from "./providers.js";
import { FileStatusEntry } from "./vcs.js";

/**
 * # Plugins
 *
 * A plugin is a bundle a machine's daemon knows about and a person can turn on or off; a
 * bundled manifest describes what it contributes (an editor pane, a widget, a theme, or a
 * background service) and what it needs (a permission list). This is the generic foundation
 * only — no plugin-specific behaviour lives here, so Asset Studio and any later plugin are
 * just registry entries against the same schemas.
 */

/**
 * `name` or `publisher.name`: lower-case, digits and dashes, one optional dot. The namespace is
 * optional until the registry lands (spec 2026-09-08 §1.3); bounded because the id names files and
 * directories on the daemon's disk (`<state_dir>/<id>.json`, `<state_dir>/plugins/<id>/`).
 */
export const PluginId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}(?:\.[a-z0-9][a-z0-9-]{0,63})?$/);
/**
 * Semver with an optional pre-release, no build metadata: what `engines.cadre` ranges compare.
 * No leading zeros, because the Rust `semver` crate the daemon compares with refuses them, and a
 * version zod admits that Rust cannot parse would be a package the Store lists and the daemon
 * cannot load. The pre-release tail is semver's own grammar for the same reason: dot-separated
 * identifiers of `[0-9A-Za-z-]`, none empty, and a purely numeric one carries no leading zero
 * (`1.0.0-01` and `1.0.0-a..b` are refused; `1.0.0-0a` is not, since `0a` is alphanumeric).
 * Bounded because the tail is otherwise open-ended.
 */
const SEMVER_PRERELEASE_IDENTIFIER = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
export const PluginVersion = z
  .string()
  .max(64)
  .regex(new RegExp(String.raw`^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-${SEMVER_PRERELEASE_IDENTIFIER}(?:\.${SEMVER_PRERELEASE_IDENTIFIER})*)?$`));
/** The CADRE versions a package works with, as a semver range (`>=0.2.0`, `^0.2`, `*`). */
export const PluginEngines = z.object({ cadre: z.string().min(1).max(64) });
export type PluginEnginesMsg = z.infer<typeof PluginEngines>;

/**
 * What a plugin may do once enabled. Closed rather than an open enum (contrast
 * `open-enum.ts`): a permission is enforced, not merely displayed, so a value this build does
 * not recognise must be refused rather than carried through — the opposite tradeoff from a
 * cosmetic field like `InjectedSpan.kind`. `downloads` lets an editor frame save files from its
 * own document; it is the one permission that changes the frame's `sandbox` attribute.
 *
 * **Most of the list is declared and shown rather than enforced — a deliberate deferral, and this
 * comment is where it is recorded.** What stands in for enforcement is stated in the
 * plugin-panel-and-data design (§5.3) and is not a second kind of permission: the scope chain
 * decides whether a contribution may stand at a level, a `plugin.data.*` call is routed to the
 * machine its identity names and never to one the payload names, and the daemon applies the
 * caller's share role on every call it forwards. A plugin that declares `data:git` and reads
 * sessions is answered, exactly as the deferral says.
 *
 * **The one exception is the empty declaration, and it is the case where the disclosure would
 * otherwise be false** (#1113, spec §5.3.1). A manifest declaring **no** `data:*` value is refused
 * every `plugin.data.*` method, because the install screen shows such a plugin no data chip at all
 * — so a list that means "this one does not read" while the plugin reads anyway is worse than no
 * list. Which `data:*` was declared is still not checked; only whether one was.
 *
 * **The one exception is the empty declaration, and it is the case where the disclosure would
 * otherwise be false** (#1113, spec §5.3.1). A manifest declaring **no** `data:*` value is refused
 * every `plugin.data.*` method, because the install screen shows such a plugin no data chip at all
 * — so a list that means "this one does not read" while the plugin reads anyway is worse than no
 * list. Which `data:*` was declared is still not checked; only whether one was.
 *
 * `downloads` remains the value with a `sandbox` attribute to change, and it is the only one that
 * changes what a frame *is* rather than what it may ask for.
 */
export const PluginPermission = z.enum([
  "network", "storage", "downloads",
  /**
   * May contribute a `panelSection` or a `panelView` — a surface inside a host panel. Carries no
   * data reach of its own: what a section may read is the `data:*` values below.
   */
  "panel",
  /** May read sessions, transcripts, subagents and presence — the `plugin.data.sessions.*` family. */
  "data:sessions",
  /** May read a session's version-control state — the `plugin.data.vcs.*` family. */
  "data:git",
  /**
   * May read file content.
   *
   * **Reserved, and no method consumes it yet.** The rule it is declared under is narrow on purpose:
   * a plugin-named path is never forwarded raw to `fs.readFile`, because for an owner the daemon
   * does not enforce path containment (`crates/cadred/src/fs.rs`, `.with_unscoped_owner_reads`), so
   * "the root" would be the whole readable disk. A file read must therefore resolve its root from
   * the plugin's own anchors and refuse anything outside it, before any `fs.*` command is built.
   * Until that lands, `plugin.data.files.read` is refused by name rather than served under a weaker
   * rule.
   */
  "data:files",
]);
export type PluginPermission = z.infer<typeof PluginPermission>;

/**
 * Where a contribution can be bound. `app < machine < project < session`: each level implies the
 * ones before it (a session has a directory on a machine). The rule for reading a level off a set
 * of anchors is `plugin-anchors.ts`, zod-free so a sandboxed frame can import it; this enum is the
 * same four names for the wire.
 */
export const PluginScopeLevel = z.enum(PLUGIN_SCOPE_LEVELS);
export type PluginScopeLevelMsg = z.infer<typeof PluginScopeLevel>;

const SCOPE_ORDER: Record<PluginScopeLevelMsg, number> = { app: 0, machine: 1, project: 2, session: 3 };

/**
 * The levels a contribution works at. `min` is what it needs to function (a directory, say); `max`
 * is the deepest binding it can make use of (a session, so it may talk to the agent). An entry
 * point standing above `min` cannot offer it; one standing below `max` opens it truncated. The
 * refinement is mirrored in `schema/refinements.json` for the JSON Schema artifact.
 */
export const PluginScope = z
  .object({
    min: PluginScopeLevel,
    max: PluginScopeLevel,
  })
  .refine((scope) => SCOPE_ORDER[scope.min] <= SCOPE_ORDER[scope.max], { message: "scope.min must not exceed scope.max" });
export type PluginScopeMsg = z.infer<typeof PluginScope>;

/**
 * Exported rather than kept as a private local, even though only this file uses the name: an
 * unexported schema reused across several object literals is still one zod *instance*, and the
 * JSON Schema emitter anchors a shared instance at wherever it first meets it — a choice that
 * follows barrel iteration order. Naming it turns that anchor into a stable top-level `$def`
 * (`collectSchemas` in `schema/emit.ts` keys every export, not just the ones the barrel's other
 * modules import), which is what `schema/determinism.test.ts` requires: the artifact must not
 * change when export order does. See `schema/hoist.ts` for the mechanism this sidesteps.
 */
export const PluginContributionId = z.string().min(1).max(128);
export const PluginContributionTitle = z.string().min(1).max(200);
/**
 * A file in the package the daemon reads and streams (`machine.plugins.asset.read`); never a URL.
 * One file name under `frame/`, so a manifest cannot name a path outside its own directory.
 */
export const PluginEntry = z.string().regex(/^frame\/[A-Za-z0-9._-]+\.html$/);
/**
 * A service's entry inside its package: `service/<name>.mjs` for a Node service, or `bin/<name>`
 * (without `.exe`, matching `ProviderDriverEntry`) for a native executable service.
 */
export const PluginServiceEntry = z.string().regex(/^(?:service\/[A-Za-z0-9._-]+\.mjs|bin\/[A-Za-z0-9._-]+)$/);
/**
 * The icon file the daemon found at a package root. A *discovered* name, not a declared one: it
 * belongs to `MachinePluginState`, never to `PluginManifest`, so a third-party manifest cannot
 * claim a file that is not on disk. Two names, nothing else, so an `<img>` never gets a path.
 */
export const PluginIconFile = z.enum(["icon.svg", "icon.png"]);
export type PluginIconFileMsg = z.infer<typeof PluginIconFile>;
/**
 * One running instantiation of a contribution — an open editor tab, a mounted widget — as
 * distinct from the contribution itself. A contribution is declared once in a manifest; a
 * person can open several of it at once, and a call, result, error or chunk has to say which
 * one it belongs to for the same reason a browser tab has an id and a window does not.
 */
export const PluginInstanceId = z.string().min(1).max(128);

/**
 * How an editor's document is hosted: a plain sandboxed iframe, or one that also carries a
 * host-managed native view. Only the `editor` arm declares it (`#1121`).
 */
export const PluginFrameKind = z.enum(["iframe", "native"]);
export type PluginFrameKindMsg = z.infer<typeof PluginFrameKind>;

/**
 * A plugin's artwork, as two *names* into sets the client bundles -- never a URL or a path, for the
 * same reason `entry` is never read as one: a manifest is data, and data must not pick which bytes
 * the host loads. A name this build does not know draws the fallback.
 */
export const PluginIconGlyph = z.enum(["canvas", "volume", "interface", "play", "companion", "theme", "sync", "help", "library"]);
export type PluginIconGlyphMsg = z.infer<typeof PluginIconGlyph>;
export const PluginIconTone = z.enum(["violet", "emerald", "sky", "rose", "amber", "slate"]);
export type PluginIconToneMsg = z.infer<typeof PluginIconTone>;
export const PluginIcon = z.object({
  glyph: PluginIconGlyph,
  tone: PluginIconTone,
});
export type PluginIconMsg = z.infer<typeof PluginIcon>;

export const PluginContributionEditor = z.object({
  kind: z.literal("editor"),
  id: PluginContributionId,
  title: PluginContributionTitle,
  entry: PluginEntry,
  scope: PluginScope,
  /**
   * `native` frames keep a host-managed native view alive and are retained across tab switches
   * rather than rebuilt; absent means `iframe`.
   */
  frame: PluginFrameKind.optional(),
});
export type PluginContributionEditorMsg = z.infer<typeof PluginContributionEditor>;

export const PluginContributionWidget = z.object({
  kind: z.literal("widget"),
  id: PluginContributionId,
  title: PluginContributionTitle,
  entry: PluginEntry,
  scope: PluginScope,
});
export type PluginContributionWidgetMsg = z.infer<typeof PluginContributionWidget>;

/** The host panels a section may be placed in. Closed, one member today: a section names a panel
 *  the host already draws, and a panel this build does not draw is refused rather than ignored. */
export const PluginPanelId = z.enum(["summary"]);
export type PluginPanelIdMsg = z.infer<typeof PluginPanelId>;

/** How much room a section may take when the panel is short. Closed, like every other length in a
 *  manifest: a size is one of two layouts, never a number. */
export const PluginSectionSizeHint = z.enum(["compact", "full"]);
export type PluginSectionSizeHintMsg = z.infer<typeof PluginSectionSizeHint>;

/**
 * A section added to a host panel the host itself draws -- a sandboxed frame in host chrome.
 *
 * The host owns everything a plugin cannot be trusted to draw: the section's seam, its title row
 * and icon, whether it is collapsed, the placeholder for a state that is not live, and the frame's
 * lifecycle. The frame owns only its own contents. That split is the whole reason this is a frame
 * and not a React component: a contribution never runs code in the host page.
 *
 * `panel` and `sizeHint` are closed enums rather than free strings for the same reason every other
 * field here is closed (contrast a `theme`'s fields): a manifest is data, and data must not name a
 * surface or a layout this build does not have.
 */
export const PluginContributionPanelSection = z.object({
  kind: z.literal("panelSection"),
  /** Which host panel. Closed on purpose: a section names a panel the host already draws. */
  panel: PluginPanelId,
  id: PluginContributionId,
  title: PluginContributionTitle,
  /** The same named-glyph set every other contribution uses -- `{ glyph, tone }`, never a URL. */
  icon: PluginIcon.optional(),
  /** How much room the section may take when the panel is short; absent means `default` room. */
  sizeHint: PluginSectionSizeHint.optional(),
  scope: PluginScope,
  /** A `frame/<id>.html` document, exactly as an editor's. */
  entry: PluginEntry,
  /*
    **`frame` was removed from this arm (`#1115`).** Every section keeps a sandboxed iframe
    controller; the manifest does not select its presentation. A controller may publish validated
    native content with `CadreBridge.renderPanel`, which reuses the host's task-panel components.
    Without a native document, its HTML frame remains visible. See `docs/plugin-panel-api.md`.
  */
});
export type PluginContributionPanelSectionMsg = z.infer<typeof PluginContributionPanelSection>;

/**
 * A full-size contribution in the right panel, opened as a workbench tab.
 *
 * The `editor` arm is this kind's file-backed case: both resolve to the same `cadre.pluginEditor`
 * pane and the same persisted tab. The difference is what each is *for*: an editor is a fixed
 * per-session surface, while a panel view is the arm a plugin reaches for when it wants a tab whose
 * subject the plugin chooses -- "click a commit, open that commit" is the case this exists for.
 *
 * **The `input`/`open` half is client-side, not on this arm** (#1103, spec §3.1). A frame of the
 * same plugin opens a view with the `cadre-plugin-bridge.open` bridge method and an opaque `input`
 * string; the client keeps that string with the tab -- beside its anchors, never among them -- and
 * hands it to the view's frame on `init`. Nothing about it reaches the manifest or the wire, which is
 * why this schema has no field for it. See `docs/plugin-panel-api.md` for the contract.
 *
 * **`frame` was removed from this arm (`#1121`), as it was from `panelSection` (`#1115`).** A native
 * frame is retained across tab switches -- hidden, with its `MessagePort` and bridge session still
 * live -- because Godot Play's host-managed native view needs that, and that is an *editor*'s reason.
 * A panel view has none: a frame whose subject the plugin chooses has no native view to keep, and a
 * tab a reader switched away from must not keep a live channel to its plugin. So a panel view is
 * always a plain iframe, torn down when its tab is not showing and rebuilt when it is. A manifest
 * that still declares the field keeps loading -- zod and the generated Rust both strip an unknown
 * key -- and the client also reads `frame` off an `editor` only (`frameKindOf` in
 * `workbench/pluginPane.tsx`), so a roster from an older daemon that still carries it is inert too.
 */
export const PluginContributionPanelView = z.object({
  kind: z.literal("panelView"),
  id: PluginContributionId,
  title: PluginContributionTitle,
  icon: PluginIcon.optional(),
  scope: PluginScope,
  entry: PluginEntry,
});
export type PluginContributionPanelViewMsg = z.infer<typeof PluginContributionPanelView>;

/**
 * A declarative theme, as data.
 *
 * Values are hex colours and constrained lengths rather than arbitrary CSS. A manifest is data,
 * not a stylesheet: keeping every field closed prevents a theme from smuggling `url(...)`, layout
 * rules or new selectors into the host. The palette's field names mirror the client's
 * `theme/schema.ts` on purpose, so a contribution converts to a client theme without a mapping
 * table that could drift.
 */
export const PluginThemeColor = z.string().regex(/^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/);
export const PluginThemePalette = z.object({
  bg: PluginThemeColor,
  surface: PluginThemeColor,
  fg: PluginThemeColor,
  muted: PluginThemeColor,
  border: PluginThemeColor,
  accent: PluginThemeColor,
  accentFg: PluginThemeColor,
  ok: PluginThemeColor,
  warn: PluginThemeColor,
  err: PluginThemeColor,
});
export type PluginThemePaletteMsg = z.infer<typeof PluginThemePalette>;
/** A CSS length in `px` or `rem` only -- `12px`, `0.75rem`. No `calc()`, no `var()`, no `em`. */
export const PluginThemeLength = z.string().regex(/^\d+(?:\.\d+)?(?:px|rem)$/);
export const PluginThemeDensity = z.enum(["compact", "comfortable", "spacious"]);
/**
 * A font family the client may know. Letters, digits and spaces only: a family is a name, and a
 * comma or a quote would make it a font *stack*, which is a stylesheet fragment. A name the client
 * does not bundle is ignored rather than emitted, so a manifest cannot reach a system font by name.
 */
export const PluginThemeFontFamily = z.string().min(1).max(64).regex(/^[A-Za-z0-9 ]+$/);
export const PluginThemeFonts = z.object({
  display: PluginThemeFontFamily.optional(),
  body: PluginThemeFontFamily.optional(),
  mono: PluginThemeFontFamily.optional(),
});
export type PluginThemeFontsMsg = z.infer<typeof PluginThemeFonts>;
/**
 * The "pop" surface style: a solid border and a hard offset shadow on raised surfaces. Both are
 * lengths, never colours -- the border takes the palette's `border`, and so does the shadow, so the
 * two cannot disagree.
 */
export const PluginThemeSurface = z.object({
  borderWidth: PluginThemeLength.optional(),
  /** The offset of the hard shadow: `4px` paints `4px 4px 0 0 <border>`. */
  popShadow: PluginThemeLength.optional(),
});
export type PluginThemeSurfaceMsg = z.infer<typeof PluginThemeSurface>;

export const PluginContributionTheme = z.object({
  kind: z.literal("theme"),
  id: PluginContributionId,
  name: PluginContributionTitle,
  radius: PluginThemeLength,
  density: PluginThemeDensity,
  light: PluginThemePalette,
  dark: PluginThemePalette,
  fonts: PluginThemeFonts.optional(),
  surface: PluginThemeSurface.optional(),
});
export type PluginContributionThemeMsg = z.infer<typeof PluginContributionTheme>;

/**
 * What runs a service: a supervised Node child (`node`), a supervised native executable inside the
 * package (`native`), or legacy code compiled into the daemon itself (`daemon`).
 */
export const PluginServiceRuntime = z.enum(["node", "daemon", "native"]);
export type PluginServiceRuntimeMsg = z.infer<typeof PluginServiceRuntime>;
/** When a supervised service starts: on first call, eagerly at daemon boot, or per workspace. */
export const PluginServiceLifecycle = z.enum(["on-demand", "eager", "per-workspace"]);
export type PluginServiceLifecycleMsg = z.infer<typeof PluginServiceLifecycle>;
export const PluginServiceAccess = z.enum(["read", "write"]);
/** One method the generic router admits: its name, whether it writes, and whether it is handed the plugin's secrets. */
export const PluginServiceMethod = z.object({
  name: z.string().min(1).max(128),
  access: PluginServiceAccess,
  secrets: z.boolean().optional(),
});
export type PluginServiceMethodMsg = z.infer<typeof PluginServiceMethod>;

/**
 * A background capability the daemon routes a `plugin.call` to; it has no UI of its own. `node`
 * runs `entry` under the generic router with `methods` as its whitelist; `daemon` binds to a
 * router compiled into the daemon by plugin id (a package cannot claim one this build does not
 * have), and may still name an `entry` when that router supervises a Node child.
 *
 * `entry` and `methods` are required when `runtime` is `node` or absent. That rule is not in this
 * schema: see `validatePluginManifest`.
 */
/**
 * One of this service's methods, offered to an agent as a tool (spec 2026-10-16 "Plugin tools for
 * agents").
 *
 * The daemon serves a session's tools over one MCP server named `cadre`, so the agent sees this tool
 * as `<plugin id>__<name>` with `.` and `-` turned into `_`. The tool's arguments are passed to
 * `method` **as its params, unchanged**: a tool describes a method for a model, it is not a second
 * API.
 *
 * `access` is what the daemon asks about: a `write` tool raises an ordinary approval in the session
 * before it runs, and a `read` tool runs without asking. A `node` service's tool must match the
 * access its method declares (see {@link validatePluginManifest}). A `daemon` service lists no
 * methods, so the tool states it, and the router still enforces its own.
 */
export const PluginAgentTool = z.object({
  /**
   * `snake_case`, at most 32 characters, unique within the package. Short enough that
   * `mcp__cadre__<plugin>__<name>` always fits the 64 characters a model's tool name may have.
   */
  name: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  method: z.string().min(1).max(128),
  access: PluginServiceAccess,
  /** A short label for people: the approval prompt and the tool list. */
  title: z.string().min(1).max(120).optional(),
  /** What the tool does and when to use it, written for the model. */
  description: z.string().min(1).max(2000),
  /** A JSON Schema object for the arguments: `{ "type": "object", ... }`. */
  inputSchema: z.record(z.string(), z.unknown()),
});
export type PluginAgentToolMsg = z.infer<typeof PluginAgentTool>;

export const PluginContributionService = z.object({
  kind: z.literal("service"),
  id: PluginContributionId,
  name: PluginContributionTitle,
  scope: PluginScope,
  /** `daemon` services need no Node runtime; absent means `node`. */
  runtime: PluginServiceRuntime.optional(),
  entry: PluginServiceEntry.optional(),
  methods: z.array(PluginServiceMethod).optional(),
  /**
   * Methods offered to agents as tools. Optional on an existing kind rather than a kind of its own,
   * deliberately: an older daemon or client drops a field it does not know but refuses a manifest
   * with a kind it does not know, so a plugin that adds tools still loads, without them, there.
   */
  tools: z.array(PluginAgentTool).max(32).optional(),
  /**
   * This service's IPC helper understands a **cancel frame** (`{ cancel: <id> }`), so the daemon
   * may stop a call it gave up on -- a timeout -- and the service kills whatever that call started.
   * Absent: the daemon never sends one, because an older helper answers an unknown frame with a
   * stray reply that would put the request/answer pairing out of step.
   */
  cancellable: z.boolean().optional(),
  /** Process lifecycle policy for supervised services (`node` / `native`). Defaults to `on-demand`. */
  lifecycle: PluginServiceLifecycle.optional(),
});
export type PluginContributionServiceMsg = z.infer<typeof PluginContributionService>;

/**
 * A versioned contract or extension-point name: `<owner plugin id>.<name>`, e.g.
 * `cadre.git-panel.reviewRequests`. The owner prefix is what lets the daemon refuse a package that
 * declares a point under another plugin's namespace (`packages.rs`); the name itself carries no
 * version, which lives beside it as a semver.
 */
export const PluginContractName = z.string().max(160).regex(/^[a-z0-9][a-z0-9-]{0,63}(?:\.[a-z0-9][a-z0-9-]{0,63})?\.[a-zA-Z][a-zA-Z0-9-]{0,63}$/);
/** How an owner accepts contributions at a point. See the composition design's mode table. */
export const PluginExtensionMode = z.enum(["collection", "decoration", "strategy"]);
export type PluginExtensionModeMsg = z.infer<typeof PluginExtensionMode>;

/**
 * A point this plugin **owns** and other plugins may extend: the owner decides layout and merging,
 * contributors supply typed data through their own service method. `version` is the contract's
 * semver, independent of the package's.
 */
export const PluginContributionExtensionPoint = z.object({
  kind: z.literal("extensionPoint"),
  id: PluginContractName,
  version: PluginVersion,
  mode: PluginExtensionMode,
  title: PluginContributionTitle.optional(),
});
export type PluginContributionExtensionPointMsg = z.infer<typeof PluginContributionExtensionPoint>;

/**
 * This plugin's contribution **to another plugin's point**. `target` names the point, `version` the
 * semver range of its contract this handler speaks, and `handler` one method of this same package's
 * own `service` -- never another package's, never an arbitrary executable. Registering grants
 * nothing: the handler runs under its own service's declared methods and access, and the broker
 * calls it with the original caller's authority, not the owner's.
 */
export const PluginContributionExtension = z.object({
  kind: z.literal("extension"),
  id: PluginContributionId,
  target: PluginContractName,
  version: z.string().min(1).max(64),
  handler: z.string().min(1).max(128),
  title: PluginContributionTitle.optional(),
});
export type PluginContributionExtensionMsg = z.infer<typeof PluginContributionExtension>;

/**
 * The host-owned contract an agent provider registers against (`cadre.agentProvider@1`, design
 * 2026-10-13 "Agent providers as plugins"). Its version is the contract's, not any package's.
 */
export const AGENT_PROVIDER_CONTRACT = { name: "cadre.agentProvider", version: "1.0.0" } as const;

/**
 * An agent integration this package provides: the provider's descriptor, registered against
 * {@link AGENT_PROVIDER_CONTRACT}. `version` is the semver range of that contract the package
 * speaks, as an `extension`'s is of its target's.
 *
 * The descriptor is the same wire {@link ProviderDescriptor} a daemon advertises on
 * `MachineProvider.descriptor`: one shape, so a provider described by a package and one described by
 * the compiled table cannot disagree about what a field means.
 *
 * Rules the schema cannot state (see {@link validatePluginManifest}): one per package; a built-in
 * provider id (`claude`, `codex`, `gemini`) only from `cadre.<id>`, any other id namespaced under
 * the declaring plugin. A daemon additionally refuses a provider it has no compiled driver for --
 * third-party drivers are the worker stage, not this one.
 */
export const PluginContributionAgentProvider = z.object({
  kind: z.literal("agentProvider"),
  id: PluginContributionId,
  version: z.string().min(1).max(64),
  provider: ProviderDescriptor,
});
export type PluginContributionAgentProviderMsg = z.infer<typeof PluginContributionAgentProvider>;

// One exported const per branch, as every other discriminated union in the barrel declares
// them: an anonymous object literal inline in the union emits as an inline JSON Schema object,
// which a struct generator has no name to give. See schema/unions.test.ts.
export const PluginContribution = z.discriminatedUnion("kind", [
  PluginContributionEditor,
  PluginContributionWidget,
  PluginContributionTheme,
  PluginContributionService,
  PluginContributionPanelSection,
  PluginContributionPanelView,
  PluginContributionExtensionPoint,
  PluginContributionExtension,
  PluginContributionAgentProvider,
]);
export type PluginContributionMsg = z.infer<typeof PluginContribution>;

/**
 * Every `kind` literal {@link PluginContribution} accepts, derived from the union itself so a new
 * arm cannot drift from what clients advertise in `client.hello.supportedContributionKinds` (#1122)
 * or what {@link decodeDaemonEventTolerant} classifies as `unknown-contribution`.
 */
export const PLUGIN_CONTRIBUTION_KINDS: readonly string[] = PluginContribution.options.flatMap((arm) =>
  arm instanceof z.ZodObject && arm.shape.kind instanceof z.ZodLiteral
    ? [String(arm.shape.kind.value)]
    : [],
);

/**
 * The bundled, author-supplied description of a plugin. Registry-provided, never written by a
 * user — the daemon reads it from a plugin's own package, and `machine.plugins.setEnabled`
 * changes only whether it applies, never the manifest itself.
 */
/**
 * One setting a plugin lets a person configure from the GUI, declared by the plugin's manifest so
 * the form is generic: the host knows how to draw a text box, a secret and a select, and the
 * plugin says which of them it needs. Values live in `<state_dir>/<pluginId>.json` (the same file
 * the plugin's service is configured from); `secret` values live apart, are written `0o600`, and
 * never come back over the wire -- `MachinePluginsConfigResult.secretsSet` only says which are set.
 */
export const PluginSettingKey = z.string().min(1).max(64).regex(/^[a-zA-Z][a-zA-Z0-9]*$/);
export const PluginSettingOption = z.object({
  value: z.string().min(1).max(200),
  label: z.string().min(1).max(200),
  /** Translations of `label`, keyed by BCP 47 tag (`zh-CN`). */
  labels: z.record(z.string(), z.string().min(1).max(200)).optional(),
});
export type PluginSettingOptionMsg = z.infer<typeof PluginSettingOption>;
export const PluginSettingField = z.object({
  key: PluginSettingKey,
  kind: z.enum(["text", "secret", "select"]),
  label: z.string().min(1).max(200),
  labels: z.record(z.string(), z.string().min(1).max(200)).optional(),
  description: z.string().min(1).max(500).optional(),
  descriptions: z.record(z.string(), z.string().min(1).max(500)).optional(),
  placeholder: z.string().min(1).max(200).optional(),
  /** `select` only: the choices, in display order. */
  options: z.array(PluginSettingOption).optional(),
});
export type PluginSettingFieldMsg = z.infer<typeof PluginSettingField>;

/**
 * A skill or prompt name: lowercase words joined by `-`, at most 40 characters. The file it names is
 * fixed by convention -- `skills/<name>/SKILL.md`, `prompts/<name>.md` -- so a manifest never carries
 * a path, and so never one that escapes its package.
 */
export const PluginAgentName = z.string().max(40).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/**
 * Know-how for the agent (spec 2026-10-16 "Plugin skills and prompts"): the directory
 * `skills/<name>/`, whose `SKILL.md` opens with front matter carrying a `description`. The daemon
 * hands a copy to the vendor's own skill loader, so the model decides when to use it.
 */
export const PluginAgentSkill = z.object({
  name: PluginAgentName,
});
export type PluginAgentSkillMsg = z.infer<typeof PluginAgentSkill>;

/**
 * A message template a person starts from the composer's `/` menu, as `/<plugin>:<name>`: the file
 * `prompts/<name>.md`, in which `$ARGUMENTS` stands for what follows the command. The daemon expands
 * it, so it is the same on every vendor.
 */
export const PluginAgentPrompt = z.object({
  name: PluginAgentName,
  /** A short label for people. */
  title: z.string().min(1).max(120).optional(),
  /** What the prompt does, shown beside it in the menu. */
  description: z.string().min(1).max(500),
  /** What to type after the command, e.g. `<what to draw>`. */
  argumentHint: z.string().min(1).max(120).optional(),
});
export type PluginAgentPromptMsg = z.infer<typeof PluginAgentPrompt>;


/**
 * The host-owned contract a VCS plugin answers per-file status through (owner, 2026-10-21: VCS
 * status is the VCS plugins' job). The method it names is called by the **daemon**, not a frame,
 * with params `{ root, kind, ignored }`, and answers {@link VcsStatusAnswer}.
 */
export const VCS_STATUS_CONTRACT = { name: "cadre.vcsStatusProvider", version: "1.0.0" } as const;

/**
 * Which VCS kinds this package reports file status for, and through which of its own service's
 * methods. A top-level field rather than a contribution kind, for `skills`' reason: an older daemon
 * refuses a kind it does not know but drops a field, so a VCS plugin still loads there, without this.
 */
export const PluginVcsStatus = z.object({
  /** `ProjectInfo.vcs.kind` values: `git`, `perforce`, ... */
  kinds: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)).min(1).max(8),
  /** A `read` method of this package's own `service`. */
  method: z.string().min(1).max(128),
  /** The semver range of {@link VCS_STATUS_CONTRACT} it speaks. */
  version: z.string().min(1).max(64),
});
export type PluginVcsStatusMsg = z.infer<typeof PluginVcsStatus>;

/**
 * A VCS plugin's answer. `applies: false` is "this root is not mine" (not a checkout of my kind, or
 * my tool is not configured), which lets the next provider -- or the daemon's built-in one -- answer;
 * an `error` is "it is mine and I could not read it". Paths are relative to `root`.
 */
export const VcsStatusAnswer = z.object({
  applies: z.boolean(),
  files: z.array(FileStatusEntry).optional(),
  error: z.string().max(2000).optional(),
});
export type VcsStatusAnswerMsg = z.infer<typeof VcsStatusAnswer>;

/** A named daemon/plugin service capability this package provides on the Service Bus. */
export const PluginCapabilityProvide = z.object({
  service: PluginContractName,
  version: PluginVersion,
  description: z.string().min(1).max(300).optional(),
});
export type PluginCapabilityProvideMsg = z.infer<typeof PluginCapabilityProvide>;

/** A named kernel or plugin service capability this package injects from the Service Bus. */
export const PluginCapabilityInject = z.object({
  service: PluginContractName,
  version: z.string().min(1).max(64),
  optional: z.boolean().optional(),
});
export type PluginCapabilityInjectMsg = z.infer<typeof PluginCapabilityInject>;

/** Middleware and event hooks a plugin service may intercept on the kernel Service Bus. */
export const PluginHookKind = z.enum([
  "service.before",
  "service.after",
  "tool.before",
  "tool.after",
  "session.event",
]);
export type PluginHookKindMsg = z.infer<typeof PluginHookKind>;

/** Reactive runtime lifecycle state computed by the kernel ServiceGraph. */
export const PluginRuntimeLifecycle = z.enum([
  "disabled",
  "pending",
  "starting",
  "active",
  "suspended",
  "failed",
]);
export type PluginRuntimeLifecycleMsg = z.infer<typeof PluginRuntimeLifecycle>;

export const PluginManifest = z.object({
  id: PluginId,
  name: z.string().min(1).max(200),
  version: PluginVersion,
  engines: PluginEngines,
  description: z.string().min(1).max(2000).optional(),
  permissions: z.array(PluginPermission),
  contributions: z.array(PluginContribution),
  settings: z.array(PluginSettingField).optional(),
  /** Absent: the client falls back to the package's own icon file, then to the first contribution kind. */
  icon: PluginIcon.optional(),
  /**
   * Other plugins this one needs, by id, each with the semver range of the package it was built
   * against. The daemon loads a package whose requirement is missing or out of range, but holds it
   * **blocked** (`MachinePluginState.blocked`): installed, not enabled, and saying why. Installing a
   * requirement never enables it, and disabling one leaves its dependents installed but inactive.
   *
   * Keyed by a plain string rather than `PluginId`: a keyed record emits `propertyNames`, which the
   * Rust generator does not carry. The daemon holds each key to the plugin-id grammar on load.
   */
  requires: z.record(z.string(), z.string().min(1).max(64)).optional(),
  /** Named services this package registers on the kernel Service Bus (Cordis `provide`). */
  provides: z.array(PluginCapabilityProvide).max(32).optional(),
  /** Named kernel or plugin services this package requires on the Service Bus (Cordis `inject`). */
  inject: z.array(PluginCapabilityInject).max(32).optional(),
  /** Middleware / lifecycle hooks this package participates in on the Service Bus. */
  hooks: z.array(PluginHookKind).max(16).optional(),
  /**
   * Skills and prompts for the agent. Top-level fields rather than contribution kinds for the reason
   * `tools` is a field: an older daemon refuses a kind it does not know but drops a field, so a
   * plugin that adds these still loads, without them, there.
   */
  skills: z.array(PluginAgentSkill).max(16).optional(),
  prompts: z.array(PluginAgentPrompt).max(32).optional(),
  /** File status for the VCS kinds this package handles. See {@link PluginVcsStatus}. */
  vcsStatus: PluginVcsStatus.optional(),
});
export type PluginManifestMsg = z.infer<typeof PluginManifest>;

/**
 * The one cross-field rule a manifest has: a `node` service (the default when `runtime` is absent)
 * must name its `entry` and its `methods`, or the generic router has nothing to run and nothing to
 * admit. A `daemon` service may carry either or neither. Returns each violation
 * as a sentence naming the contribution, empty when the manifest is good.
 *
 * A function rather than a `.superRefine` on `PluginManifest`, deliberately. A refinement is
 * invisible to the JSON Schema emitter, so `schema/fence.test.ts` requires every one to be
 * transcribed into `refinements.json` as `if`/`then`/`else`, fuzzed, vectored and run by the Go
 * conformance runner — and the generated Rust struct could still not carry it, since both fields
 * stay `Option` whatever `runtime` says. Once the daemon loads packages (spec 2026-09-08 §2.1,
 * §2.2) it applies this rule in Rust on load and at install, and a client that receives a roster
 * can apply it here before trusting an entry. Run it after `PluginManifest.parse`, never instead
 * of it.
 */
export const validatePluginManifest = (manifest: PluginManifestMsg): string[] => {
  const problems: string[] = agentProviderProblems(manifest);
  problems.push(...agentToolProblems(manifest));
  problems.push(...agentNameProblems(manifest));
  manifest.contributions.forEach((contribution, index) => {
    if (contribution.kind !== "service") return;
    const runtime = contribution.runtime ?? "node";
    const where = `contributions[${index}] (${contribution.id})`;
    if (runtime === "node") {
      if (contribution.entry === undefined || !contribution.entry.startsWith("service/")) {
        problems.push(`${where}: a node service must name its entry under service/`);
      }
      if (contribution.methods === undefined) {
        problems.push(`${where}: a node service must list the methods the router may admit`);
      }
    } else if (runtime === "native") {
      if (contribution.entry === undefined || !contribution.entry.startsWith("bin/")) {
        problems.push(`${where}: a native service must name its executable under bin/`);
      }
      if (contribution.methods === undefined) {
        problems.push(`${where}: a native service must list the methods the router may admit`);
      }
    }
  });
  return problems;
};

/**
 * The agent-tool rules {@link validatePluginManifest} applies, in the words the daemon's loader
 * (`check_agent_tools` in `packages.rs`) uses: names unique in the package, an input schema that is
 * a JSON Schema object, and -- for a `node` service, whose methods are declared -- a method that
 * exists with the access the tool claims.
 */
const agentToolProblems = (manifest: PluginManifestMsg): string[] => {
  const problems: string[] = [];
  const seen = new Set<string>();
  manifest.contributions.forEach((contribution, index) => {
    if (contribution.kind !== "service" || contribution.tools === undefined) return;
    const runtime = contribution.runtime ?? "node";
    const declared = runtime === "node" || runtime === "native" ? contribution.methods ?? [] : undefined;
    for (const tool of contribution.tools) {
      const where = `contributions[${index}] (${contribution.id}) tool ${tool.name}`;
      if (seen.has(tool.name)) problems.push(`${where}: a tool name is used twice in this package`);
      seen.add(tool.name);
      if (tool.inputSchema.type !== "object") problems.push(`${where}: inputSchema must be a JSON Schema with "type": "object"`);
      if (declared !== undefined) {
        const method = declared.find((candidate) => candidate.name === tool.method);
        if (method === undefined) problems.push(`${where}: ${tool.method} is not a method of this service`);
        else if (method.access !== tool.access) problems.push(`${where}: ${tool.method} is a ${method.access} method, not ${tool.access}`);
      }
    }
  });
  return problems;
};

/**
 * Skill names unique among the package's skills, prompt names among its prompts -- in the words the
 * daemon's loader (`check_agent_skills` in `packages.rs`) uses. The files they name are the daemon's
 * to check: only it holds them.
 */
const agentNameProblems = (manifest: PluginManifestMsg): string[] => {
  const problems: string[] = [];
  for (const [field, entries] of [["skills", manifest.skills], ["prompts", manifest.prompts]] as const) {
    const seen = new Set<string>();
    for (const entry of entries ?? []) {
      if (seen.has(entry.name)) problems.push(`${field} ${entry.name}: a name is used twice in this package`);
      seen.add(entry.name);
    }
  }
  return problems;
};

/** The provider ids built into CADRE, which only their own `cadre.<id>` package may declare. */
export const BUILTIN_PROVIDER_IDS = ["claude", "codex", "gemini"] as const;

/**
 * The `agentProvider` rules {@link validatePluginManifest} applies. The daemon applies the same rules
 * on load (`crates/cadred/src/plugins/packages.rs`) and the registry on publish
 * (`services/api/internal/registry/publish.go`), in the same words.
 */
const agentProviderProblems = (manifest: PluginManifestMsg): string[] => {
  const problems: string[] = [];
  const providers = manifest.contributions.flatMap((contribution, index) =>
    contribution.kind === "agentProvider" ? [{ contribution, index }] : [],
  );
  if (providers.length > 1) problems.push("a package provides at most one agentProvider");
  for (const { contribution, index } of providers) {
    const where = `contributions[${index}] (${contribution.id})`;
    const providerId = contribution.provider.providerId;
    if ((BUILTIN_PROVIDER_IDS as readonly string[]).includes(providerId)) {
      if (manifest.id !== `cadre.${providerId}`) {
        problems.push(`${where}: the built-in provider ${providerId} can only be declared by cadre.${providerId}`);
      }
    } else if (!providerId.startsWith(`${manifest.id}.`)) {
      problems.push(`${where}: a provider id must be namespaced under its plugin, as ${manifest.id}.<name>`);
    }
    if (!contractRangeAdmits(contribution.version, AGENT_PROVIDER_CONTRACT.version)) {
      problems.push(
        `${where}: ${contribution.version} does not admit ${AGENT_PROVIDER_CONTRACT.name} ${AGENT_PROVIDER_CONTRACT.version}`,
      );
    }
    const isBuiltin = (BUILTIN_PROVIDER_IDS as readonly string[]).includes(providerId);
    for (const driver of contribution.provider.drivers) {
      const runtime = driver.runtime ?? "daemon";
      if (runtime === "native") {
        if (driver.entry === undefined) {
          problems.push(`${where}: native driver ${JSON.stringify(driver.id)} must name its entry under bin/`);
        }
      } else {
        if (driver.entry !== undefined) {
          problems.push(`${where}: daemon driver ${JSON.stringify(driver.id)} must not name a native entry`);
        }
        if (!isBuiltin && driver.kind === "session" && driver.enabled) {
          problems.push(
            `${where}: third-party session driver ${JSON.stringify(driver.id)} must use runtime "native"`,
          );
        }
      }
    }
  }
  return problems;
};

/**
 * Whether a contract range admits a version. Exactly two forms are read, `^X.Y.Z` and `>=X.Y.Z`;
 * anything else admits nothing, so it is reported rather than guessed at.
 *
 * Two forms rather than "semver" because the parsers on the three sides disagree beyond them: a bare
 * `1.0.0` is an exact version to npm's semver and `^1.0.0` to Rust's `semver` crate. The daemon
 * (`agent_provider_range_admits` in `packages.rs`) and the registry read the same two forms the same
 * way, so a manifest one side accepts the others cannot refuse.
 */
const contractRangeAdmits = (range: string, version: string): boolean => {
  // No trim here: only the whole range is trimmed, so `^ 1.0.0` is refused, as the daemon refuses it.
  // At most fifteen digits a part, the daemon's cap too: every such number is exact here, so the two
  // sides never read the same digits as different values.
  const parse = (text: string): [number, number, number] | undefined => {
    const match = /^(\d{1,15})\.(\d{1,15})\.(\d{1,15})$/.exec(text);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
  };
  const compare = (a: [number, number, number], b: [number, number, number]) =>
    a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const target = parse(version);
  if (target === undefined) return false;
  const trimmed = range.trim();
  if (trimmed.startsWith("^")) {
    const floor = parse(trimmed.slice(1));
    if (floor === undefined) return false;
    const ceiling: [number, number, number] =
      floor[0] > 0 ? [floor[0] + 1, 0, 0] : floor[1] > 0 ? [0, floor[1] + 1, 0] : [0, 0, floor[2] + 1];
    return compare(target, floor) >= 0 && compare(target, ceiling) < 0;
  }
  if (trimmed.startsWith(">=")) {
    const floor = parse(trimmed.slice(2));
    return floor !== undefined && compare(target, floor) >= 0;
  }
  return false;
};

/** Where a package on a machine came from. `bundled` ships with the app; the others were installed. */
export const PluginInstallSource = z.enum(["bundled", "registry", "url", "path"]);
export type PluginInstallSource = z.infer<typeof PluginInstallSource>;
/** `<os>-<cpu>` from `{win32,darwin,linux}-{x64,arm64}`, or `any` for a package with no native code. */
export const PluginPlatform = z.string().regex(/^(?:any|(?:win32|darwin|linux)-(?:x64|arm64))$/);
export const PluginInstalled = z.object({
  version: PluginVersion,
  source: PluginInstallSource,
  url: z.string().max(2048).optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  installedAt: Timestamp,
  platform: PluginPlatform,
});
export type PluginInstalledMsg = z.infer<typeof PluginInstalled>;
/** A bundled copy hidden by a user-installed one of the same id. */
export const PluginShadowed = z.object({ version: PluginVersion });

/** One packaged skill preference. Actual availability also requires its enabled, unblocked plugin. */
export const PluginAgentSkillState = z.object({ name: PluginAgentName, enabled: z.boolean() });
/** One plugin as a machine reports it: its manifest, whether it is enabled, and where it came from. */
export const MachinePluginState = z.object({
  /** Present only when individual packaged-skill control is supported. Future chats only. */
  agentSkills: z.array(PluginAgentSkillState).max(16).optional(),
  manifest: PluginManifest,

  enabled: z.boolean(),
  /**
   * Which icon file the daemon actually saw at the package root -- `icon.svg` if it is there, else
   * `icon.png`, else absent. Discovered rather than declared so a third-party manifest cannot name
   * a file that is not on disk; a client may read it through `machine.plugins.asset.read`, whose
   * `PluginAssetPath` already admits both names.
   */
  iconFile: PluginIconFile.optional(),
  /**
   * Optional because today's daemon does not send it: the package loader (spec 2026-09-08 §2.1)
   * is what fills it, for bundled and installed packages alike. A client reading a roster without
   * it is talking to a daemon that predates packages.
   */
  installed: PluginInstalled.optional(),
  /**
   * The id of a permissions question this plugin is waiting on (spec 2026-09-30 §5.3), present
   * exactly while an install has changed the declaration and nobody has answered.
   *
   * **On the roster because the roster is where a person finds out.** A plugin held here is
   * **disabled on this machine** and stays that way until an answer arrives, and the answer has to
   * name the question — so a client that could not read the id here would offer an Enable button
   * the daemon refuses, leaving the plugin off with nothing on screen to explain it. With it, the
   * screen is shown again for whichever window opens the Store next, and an Enable carries the id.
   *
   * Absent means no question is open — including on a daemon that predates the rule, where no
   * question can be open either.
   */
  question: z.string().min(1).max(64).optional(),
  shadowed: PluginShadowed.optional(),
  /**
   * Why this plugin cannot run on this machine although its package loaded: a `requires` entry
   * that is missing, disabled or out of range, or an extension whose target point is absent or
   * speaks an incompatible contract. **One sentence per reason**, written by the daemon. A blocked
   * plugin may still be enabled -- the switch is the person's -- but its service and extensions
   * stay inactive until every reason clears, and a dependent never blocks the plugin it extends.
   */
  blocked: z.array(z.string().min(1).max(500)).max(32).optional(),
  /** Reactive ServiceGraph lifecycle state when reported by the microkernel plugin host. */
  lifecycleState: PluginRuntimeLifecycle.optional(),
});
export type MachinePluginStateMsg = z.infer<typeof MachinePluginState>;

/**
 * Why a package could not be read, as a **category** rather than a sentence.
 *
 * A category and not prose because the two are read by different consumers. A sentence is what a
 * person needs and only the daemon can write it (it is the one that opened the file); a category is
 * what a *reader in another language* needs, and what a client that met an entry it cannot parse
 * can honestly produce for itself. So the wire carries both: this list, and the producer's own
 * `reason` beside it for the detail.
 *
 * **Open, not closed**, which is the decision this field most obviously gets wrong. Both fields
 * that carry it live on a message a *newer daemon* produces, and a closed enum there would be the
 * very defect this change exists to fix: a daemon that grows a category (a signature check, a
 * platform mismatch) would make `MachinePluginBroken` fail to parse, then its `broken` array, then
 * the whole `machine.plugins.result` -- one new word taking out every plugin on the machine. See
 * `open-enum.ts` for the rule; a category is exactly a value worth keeping and worth degrading.
 *
 * The members below are what this build *names*, never what the protocol permits. A reader that
 * meets one it does not know shows `other`'s sentence, which is what every one of them degrades to
 * -- a client is not going to invent prose about a failure it has never heard of.
 */
export const PLUGIN_UNREADABLE_REASONS = [
  /** A contribution `kind` this build does not have. The package may be fine on a newer one. */
  "unknown-contribution",
  /** Not readable as a manifest: bad JSON, a missing field, a rule in `validate_package` it breaks. */
  "malformed-manifest",
  /** The manifest names a file the package does not carry. */
  "missing-file",
  /** `engines.cadre` does not admit the build reading it. */
  "incompatible-engines",
  /** Anything else. The prose `reason` is the detail, as it was before this field existed. */
  "other",
] as const;
export const PluginUnreadableReason = openEnum(PLUGIN_UNREADABLE_REASONS);
export type PluginUnreadableReasonMsg = z.infer<typeof PluginUnreadableReason>;

/**
 * A roster entry a **reader** could not read, when it read the roster per entry instead of refusing
 * the list. The counterpart of {@link MachinePluginBroken}: that one is a package the *daemon*
 * refused, this one is an entry the *client* refused, and a Store shows both in one place because to
 * a person they are one fact -- a plugin that is not there.
 *
 * It exists because `PluginContribution` is a closed union, so an arm from a newer build is a hard
 * parse failure, and the failure used to be taken by the whole `machine.plugins.result`: one arm an
 * older client does not know and **every** plugin on that machine disappeared. Measured, not
 * assumed (see the test named for it), and the reason the roster is now read per entry.
 *
 * **A refusal may echo only what the caller sent**, which is why there is no path here and no
 * `directory` as {@link MachinePluginBroken} has. An entry this reader refused is one whose *id* it
 * may or may not have managed to read, and the daemon is the only party that knows which directory
 * that was -- and it already says so in its own `broken` list, which is the one the Store offers
 * Uninstall against. Naming a directory here would be inventing one from a document that failed to
 * parse, and it would be the reader shipping a path the producer deliberately does not.
 *
 * `pluginId` and `name` are both optional because the field that carries them is inside the document
 * that failed: an entry with an unreadable third contribution has a perfectly good id, and one whose
 * `manifest` is not an object has neither. A card with neither still says the one thing that is
 * certainly true -- something on this machine could not be read, and why.
 */
export const MachinePluginUnreadable = z.object({
  pluginId: PluginId.optional(),
  name: z.string().min(1).max(200).optional(),
  reason: PluginUnreadableReason,
});
export type MachinePluginUnreadableMsg = z.infer<typeof MachinePluginUnreadable>;

/**
 * A package directory the daemon could not load, and why. Reported, never silently dropped.
 *
 * `directory` is **root-relative** — `<id>/<version>` under the installed root, the package's own
 * directory name under a bundled one — and so is every path a `reason` mentions. This field reaches
 * *every* relay role, and an earlier version sent the daemon's absolute path, which handed anyone
 * who could read a roster the machine's username and the shape of its checkout. It is also exactly
 * the shape `machine.plugins.uninstall`'s `directory` takes ({@link PluginPackageDirectory}), so
 * what a Store lists is what it may send back with nothing to rewrite in between.
 *
 * The **type stays permissive** rather than becoming `PluginPackageDirectory`, deliberately: a
 * daemon older than that change still sends an absolute path, and a stricter type would fail the
 * parse of the *whole roster* over one entry that only exists to be displayed. So the invariant is
 * the producer's, the client renders whatever arrives, and the daemon refuses an out-of-grammar
 * `directory` when one is sent back to it.
 */
export const MachinePluginBroken = z.object({
  directory: z.string().min(1).max(4096),
  reason: z.string().min(1).max(2000),
  /**
   * Which class of failure this is, for a reader that has to label it in its own language. Optional
   * because a daemon older than this field sends none, and absent means the same as `other`: show
   * the prose and say nothing more specific. Never a substitute for `reason` -- the category is what
   * a Store groups by, the sentence is what a person acts on.
   */
  category: PluginUnreadableReason.optional(),
});
export type MachinePluginBrokenMsg = z.infer<typeof MachinePluginBroken>;

/**
 * What a `plugin.call` runs against: always a machine, then the deeper links of the scope chain
 * (`plugin-anchors.ts`) -- a project directory, and a session within it. Its own type, rather than
 * inlining the fields on `PluginCall`, keeps the request and response identity structurally
 * identical. `machineId` is required because a call always targets a machine: an `app`-level
 * contribution has no service, and the transport routes by this field.
 */
export const PluginContextRef = z.object({
  machineId: MachineId,
  /** Names a session on the machine; the call is then at the `session` level. */
  sessionId: SessionId.optional(),
  /**
   * A project directory, authorized by the daemon; the call is at the `project` level when it is
   * the deepest link. A session call may carry its directory too -- the daemon takes a session's
   * directory from the session itself and ignores this field at that level.
   */
  workspacePath: z.string().min(1).max(4096).optional(),
});
export type PluginContextRefMsg = z.infer<typeof PluginContextRef>;

/**
 * Invoke a method on one plugin's `service` contribution.
 *
 * `params` is opaque here on purpose: this is the generic plugin transport, and what a given
 * contribution's methods accept is that plugin's own contract, not the protocol's.
 *
 * Bindable to more than `pluginId` alone: `contributionId` says which of a plugin's several
 * contributions the call is for, and `instanceId` says which open instance of that
 * contribution — an editor tab, say — when more than one may be open at once and the answer
 * must land on the right one rather than on whichever the caller opened most recently.
 */
export const PluginCall = z.object({
  type: z.literal("plugin.call"),
  context: PluginContextRef,
  pluginId: PluginId,
  contributionId: PluginContributionId,
  /** Which open instance of `contributionId` this call is for. Absent for a stateless call. */
  instanceId: PluginInstanceId.optional(),
  method: z.string().min(1).max(128),
  params: z.unknown().optional(),
  requestId: RequestId.optional(),
});
export type PluginCallMsg = z.infer<typeof PluginCall>;

/**
 * A `plugin.call` that finished.
 *
 * Echoes `requestId` so a caller with one outstanding call can settle the promise it made, and
 * echoes `context`/`contributionId`/`instanceId` besides — the identity `PluginCall` sent — so
 * a caller that is not tracking `requestId` (a widget instance mounted after the call it cares
 * about was sent, say) can still route the answer by who it is *for* rather than only by who
 * asked.
 */
export const PluginResult = z.object({
  type: z.literal("plugin.result"),
  requestId: RequestId.optional(),
  context: PluginContextRef,
  pluginId: PluginId,
  contributionId: PluginContributionId,
  instanceId: PluginInstanceId.optional(),
  result: z.unknown().optional(),
});
export type PluginResultMsg = z.infer<typeof PluginResult>;

/**
 * A `plugin.call` that failed, or a call naming a plugin/contribution/instance the daemon does
 * not have. Carries the same identity `PluginResult` echoes, for the same routing reason.
 */
export const PluginError = z.object({
  type: z.literal("plugin.error"),
  requestId: RequestId.optional(),
  context: PluginContextRef,
  pluginId: PluginId,
  contributionId: PluginContributionId,
  instanceId: PluginInstanceId.optional(),
  message: z.string().min(1).max(2000),
});
export type PluginErrorMsg = z.infer<typeof PluginError>;

/**
 * A namespaced topic for plugin-owned protocol messages (`plugin.message` and `plugin.event`).
 * Lets plugins exchange custom domain messages over CADRE's transport without extending the
 * closed core protocol union (#120).
 */
export const PluginTopic = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/);

/**
 * A plugin-owned client->daemon custom message routed through the plugin's authorized service
 * worker (`#120`). Carries the same context and identity envelope as {@link PluginCall}.
 */
export const PluginMessage = z.object({
  type: z.literal("plugin.message"),
  context: PluginContextRef,
  pluginId: PluginId,
  contributionId: PluginContributionId,
  instanceId: PluginInstanceId.optional(),
  topic: PluginTopic,
  payload: z.unknown().optional(),
  requestId: RequestId.optional(),
});
export type PluginMessageMsg = z.infer<typeof PluginMessage>;

/**
 * A plugin-owned daemon->client push event broadcast to authorized viewers of `context` (`#120`).
 * The daemon stamps `pluginId` from the authenticated worker so a plugin cannot spoof another
 * plugin's event namespace.
 */
export const PluginEvent = z.object({
  type: z.literal("plugin.event"),
  context: PluginContextRef,
  pluginId: PluginId,
  topic: PluginTopic,
  payload: z.unknown().optional(),
});
export type PluginEventMsg = z.infer<typeof PluginEvent>;

/**
 * Read every bundled plugin the local machine knows about and whether each is enabled there.
 */
export const MachinePluginsReadCmd = z.object({
  type: z.literal("machine.plugins.read"),
  machineId: MachineId,
  requestId: RequestId.optional(),
});
export type MachinePluginsReadCmdMsg = z.infer<typeof MachinePluginsReadCmd>;

/**
 * Turn one plugin on or off for a machine. Persisted in `~/.cadre/plugins.json`, not
 * `config.json` — a plugin's enable state is its own file for the same reason `config.json`
 * is patched rather than replaced: two unrelated writers must not clobber each other's
 * section, and a plugin roster is unrelated to model/provider configuration.
 *
 * Disabling a plugin never discards its data; it only stops the daemon from routing
 * `plugin.call`s to it and from advertising its contributions.
 */
export const MachinePluginsSetEnabledCmd = z.object({
  type: z.literal("machine.plugins.setEnabled"),
  machineId: MachineId,
  pluginId: PluginId,
  /**
   * The question this toggle answers, when it answers §5.3's re-raised permission screen — the
   * opaque id the install reported as `installed.question`. Absent for an ordinary Enable/Disable.
   *
   * # Why an id, and not the version or the declaration
   *
   * An install can land while the screen is up, so the declaration can be replaced between the
   * question and the answer. Binding the answer to the version is not enough — a manifest's version
   * is a string the package chooses, and v2 can be replaced by v3 and then by a *different* v2 — and
   * binding it to the declaration is not enough either, because the record it would be compared
   * against is overwritten by each install. Independent reviews found both. An id minted per raised
   * question cannot be reproduced by a later install, so an answer either names the question on
   * file or is refused as stale.
   */
  answering: z.string().min(1).max(64).optional(),
  /** Requires agentSkills support in the roster. Changes only this skill, never its plugin. */
  skill: PluginAgentName.optional(),
  enabled: z.boolean(),
  requestId: RequestId.optional(),
});
export type MachinePluginsSetEnabledCmdMsg = z.infer<typeof MachinePluginsSetEnabledCmd>;

/**
 * The answer to `machine.plugins.read`, and to a `machine.plugins.setEnabled` that succeeded —
 * the state *after* the change, so a client never has to re-read and two clients toggling the
 * same machine converge on what the daemon holds, the same guarantee `MachineModelsResult`
 * gives for models.
 */
/** Read one plugin's configured values on a machine. Secrets come back as names only. */
export const MachinePluginsConfigReadCmd = z.object({
  type: z.literal("machine.plugins.config.read"),
  machineId: MachineId,
  pluginId: PluginId,
  requestId: RequestId.optional(),
});
export type MachinePluginsConfigReadCmdMsg = z.infer<typeof MachinePluginsConfigReadCmd>;

/**
 * Write one plugin's configuration. `values` replaces every non-secret declared setting it names
 * (an empty string clears one); `secrets` sets a secret to the given string or clears it with
 * `null`, and a secret not named is left as it is -- the GUI never holds the current secret, so it
 * cannot echo it back.
 */
export const MachinePluginsConfigWriteCmd = z.object({
  type: z.literal("machine.plugins.config.write"),
  machineId: MachineId,
  pluginId: PluginId,
  values: z.record(z.string(), z.string().max(2000)),
  secrets: z.record(z.string(), z.string().max(4000).nullable()).optional(),
  requestId: RequestId.optional(),
});
export type MachinePluginsConfigWriteCmdMsg = z.infer<typeof MachinePluginsConfigWriteCmd>;

/** The state after a read or a successful write. Only declared settings are reported. */
export const MachinePluginsConfigResult = z.object({
  type: z.literal("machine.plugins.config.result"),
  machineId: MachineId,
  pluginId: PluginId,
  requestId: RequestId.optional(),
  values: z.record(z.string(), z.string()),
  secretsSet: z.array(PluginSettingKey),
  /**
   * Values the daemon found on its machine for a declared text setting, keyed by setting, in the
   * order it would try them -- the choices the form offers beside the box. Today that is
   * `godotPath`: the Godot programs installed by WinGet, Scoop, Steam, Homebrew, an app bundle or on
   * `PATH` (#1384). Absent from an older daemon, and for a setting with nothing found.
   */
  detected: z.record(z.string(), z.array(z.string().min(1))).optional(),
});
export type MachinePluginsConfigResultMsg = z.infer<typeof MachinePluginsConfigResult>;

/**
 * The package one `machine.plugins.install` put there — the daemon's own answer to "what did that
 * do", rather than something a caller works out for itself.
 *
 * It exists because the reply to an install is the **whole roster**, which is right for every other
 * reader of it and useless for naming the one package that arrived. Both clients used to reconstruct
 * this by difference: the Plugin Store diffed the ids it held before the call, and `cadre plugin
 * install` read the roster twice on one connection and compared `(version, installedAt, source)`.
 * Both are heuristics for a fact the daemon already had, and both are wrong in the same case — a
 * reinstall of a version that was already there changes no id and, on a coarse clock, no stamp.
 *
 * `replaced` is the version that was installed before, when this install replaced one. Absent for a
 * first install, and absent for a reinstall of the identical version only if nothing was recorded.
 */
export const PluginInstallOutcome = z.object({
  pluginId: PluginId,
  version: PluginVersion,
  /** The version this replaced, when it replaced one. */
  replaced: PluginVersion.optional(),
  /**
   * Whether this install **changed what the package declares** — the fact that re-raises the
   * install screen (spec 2026-09-30 §5.3).
   *
   * # The rule, in one place
   *
   * The screen is shown again, as a confirmation and not a prompt, and the plugin is left **disabled
   * on the machine until the person answers**, whenever the incoming version's `permissions` set is
   * not a subset of the installed version's.
   *
   * **The comparison is the daemon's, and this field is that comparison's answer rather than a
   * hint.** A reader in the window cannot make it: the previous version's manifest is a file the
   * install has already deleted by the time anyone in the window hears about it, and the one
   * surface that has to decide — the confirmation — would otherwise reconstruct a security decision
   * from two manifests it does not both hold.
   *
   * # What "not a subset" means here, and the one reading this implements
   *
   * §5.3 states the rule twice and the two sentences part company on exactly one case. The rule
   * proper is `A ⊄ B` — a subset does not re-raise — under which a *removal* (A ⊂ B, and strictly
   * narrower) does not re-raise either. The section's own paragraph on withdrawal says the
   * opposite in as many words: removing `data:sessions` "changes the declaration and re-raises the
   * install screen", so that what the person agreed to is refreshed rather than left standing.
   *
   * **This implementation takes the second reading: the screen is re-raised whenever the set
   * changed (`A ≠ B`), which is `A ⊄ B` plus removal.** That is the reading under which both of the
   * section's sentences are true, and the case they disagree about is the only one it decides. Both
   * readings agree on everything else: an identical set does not re-raise, and neither does a
   * reinstall of the same version. An *addition* is the case the rule was written for and the two
   * readings agree there too.
   *
   * The conservative branch is taken on purpose. The rule's whole justification is that the
   * disclosure must stay true, and §5.3 gives the removal its own sentence *because the declaration
   * is the disclosure* — a screen the person re-reads is cheap; a declaration that changed under
   * them is the defect.
   *
   * **A removal never takes a capability away.** §5.3 is explicit that nothing enforces a declared
   * permission, so no code path here revokes anything. The plugin is disabled pending an answer,
   * which is the control a person has anyway (disabling it on the machine), and answering restores
   * it — no capability is removed, because there was never a gate to remove.
   *
   * # When it is absent or false
   *
   * Absent on any result that is not an install's own reply, for {@link PluginInstallOutcome}'s
   * reason. False — or absent, from a daemon that predates the rule — means **do not re-raise**,
   * which is the truthful reading of both. A first install has no installed set to compare against,
   * so the ordinary install screen is the whole answer and this rule adds no second one. And an
   * unreadable or unrecorded previous manifest leaves nothing to compare: that is stated rather than
   * guessed, because treating it as an empty set would report every permission as added on nothing
   * but an upgrade from an older daemon.
   */
  permissionsChanged: z.boolean().optional(),
  /**
   * The permissions this package declares and the version it replaced did **not** — the delta, for
   * the screen to list. Empty on a first install, and empty when the set changed by *removal* alone
   * (nothing was added, and the screen says so rather than showing an empty list of additions).
   *
   * Present exactly when {@link PluginInstallOutcome.permissionsChanged} is true.
   */
  addedPermissions: z.array(PluginPermission).optional(),
  /**
   * The id of the question this install raised, present exactly when `permissionsChanged` is true.
   * The answer echoes it as `machine.plugins.setEnabled`'s `answering`; see there for why an id.
   */
  question: z.string().min(1).max(64).optional(),
});
export type PluginInstallOutcomeMsg = z.infer<typeof PluginInstallOutcome>;

/**
 * The most rows `MachinePluginsResult.unreadable` carries (#1118). Far above any real machine's
 * package count; a reader that would exceed it folds the rest into one `other` row. The Rust reader
 * holds the same number (`crates/cadre-transport/src/frame.rs`), and a test keeps the two equal.
 */
export const MACHINE_PLUGINS_UNREADABLE_MAX = 256;

/**
 * The most rows `MachinePluginsResult.broken` carries (#1196). A daemon builds this list from its
 * own package directories, so a real one is nowhere near it; the bound is for a relayed peer. The
 * Rust reader holds the same number (`frame.rs` `BROKEN_MAX`), checked against the artifact.
 */
export const MACHINE_PLUGINS_BROKEN_MAX = 256;

export const MachinePluginsResult = z.object({
  type: z.literal("machine.plugins.result"),
  /**
   * The machine whose roster this is. Optional only for wire compatibility with the first v1
   * implementation; daemon-originated results always include it. It is what lets an unsolicited
   * post-write broadcast update every local window without guessing which machine changed.
   */
  machineId: MachineId.optional(),
  /**
   * Monotonically increases after each successful write for this daemon lifetime. Optional for
   * compatibility with the initial v1 wire shape; new daemons always include it. Clients use it
   * to order one window's correlated reply against another window's broadcast.
   */
  revision: z.number().int().nonnegative().optional(),
  requestId: RequestId.optional(),
  plugins: z.array(MachinePluginState),
  /** Absent on older daemons that require a session for editor calls. Superseded by `supportedLevels`. */
  supportsProjectContext: z.boolean().optional(),
  /**
   * The scope levels this daemon serves a `plugin.call` at. Absent on older daemons: read
   * `supportsProjectContext` (`["project", "session"]` when true), else assume `["session"]`.
   */
  supportedLevels: z.array(PluginScopeLevel).optional(),
  /**
   * **Bounded** ({@link MACHINE_PLUGINS_BROKEN_MAX}, #1196) for the reason `unreadable` is: each row
   * is a peer's to send, and a long list of valid ones passed every reader whole. The readers keep
   * the first rows up to the bound and fold the rest into the one `other` trace in `unreadable`.
   */
  broken: z.array(MachinePluginBroken).max(MACHINE_PLUGINS_BROKEN_MAX).optional(),
  /**
   * Entries that could not be delivered to or read by this peer ({@link MachinePluginUnreadable}).
   * Filled by either:
   * - a **daemon** filtering a roster for a client whose `client.hello.supportedContributionKinds`
   *   omits a contribution kind a package declares (#1122, #1067 §3.2 option 1), reporting that
   *   package as present-but-unloadable (`reason: "unknown-contribution"`) so the client loses
   *   that package alone rather than failing the whole roster parse; or
   * - a **tolerant reader** repairing a roster per entry when it meets a contribution arm it does
   *   not know or an entry that is not a `MachinePluginState` at all (#1101).
   *
   * **Bounded** ({@link MACHINE_PLUGINS_UNREADABLE_MAX}, #1118). Each row is built from whatever a
   * peer's roster held, and a `null` entry is two bytes: unbounded, a long list of them is a full
   * row each, held per machine and rendered without a window. Both tolerant readers and the daemon
   * filter stop at the bound and fold the rest into the one `other` row with no id (#1123), so a
   * filtered or repaired roster always fits.
   */
  unreadable: z.array(MachinePluginUnreadable).max(MACHINE_PLUGINS_UNREADABLE_MAX).optional(),
  /** Ids with an install in flight (plan 2 fills this; empty until then). */
  installing: z.array(PluginId).optional(),
  /**
   * The package a `machine.plugins.install` just installed, named by the daemon that installed it.
   *
   * **Optional because most results have no installed package to name.** A `machine.plugins.read`,
   * a `machine.plugins.setEnabled`, an *uninstall* and the uncorrelated post-write broadcast all
   * answer with this same message type, and none of them installed anything — so absent means "this
   * result is not an install's answer", never "an install that did not say what it did". A caller
   * that wants the id of a package that arrived reads it only off the reply correlated to its own
   * install request.
   */
  installed: PluginInstallOutcome.optional(),
});
export type MachinePluginsResultMsg = z.infer<typeof MachinePluginsResult>;

/**
 * Read a frame document, icon or checked Markdown file of a declared packaged skill. The daemon
 * refuses paths outside those assets — a package directory is not a file server — and answers
 * with `plugin.asset.chunk` binary frames, 256 KiB each, `seq`-numbered,
 * the last marked `final`, as `fs.readFile` does. A refusal is the out-of-band error event.
 */
export const PluginAssetPath = z.string().regex(/^(?:frame\/[A-Za-z0-9._-]+\.html|icon\.png|icon\.svg|skills\/[a-z0-9]+(?:-[a-z0-9]+)*\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9._-]+\.md)$/);
export const MachinePluginsAssetReadCmd = z.object({
  type: z.literal("machine.plugins.asset.read"),
  machineId: MachineId,
  pluginId: PluginId,
  path: PluginAssetPath,
  requestId: RequestId,
});
export type MachinePluginsAssetReadCmdMsg = z.infer<typeof MachinePluginsAssetReadCmd>;
/** The `BinaryFrameHeader.type` of an asset read's chunks. */
export const PLUGIN_ASSET_CHUNK = "plugin.asset.chunk";
/** The largest package file the daemon will stream. */
export const PLUGIN_ASSET_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Fetch a package from a registry by id and version.
 *
 * Accepted by this schema, and **refused by the daemon in this release**: there is no registry to
 * resolve `pluginId`/`version` against yet, so a daemon that receives one answers with an error
 * rather than an install. The branch is here now because the wire is the thing that has to be
 * agreed before both ends exist — when the registry service lands, an already-shipped client can
 * send this without a protocol bump. Do not read its presence as working support.
 *
 * `registry` carries the same `https?` guard as `PluginInstallSourceUrl.url`, and for the same
 * reason: it is a base the daemon fetches, so a scheme some other handler would resolve turns
 * "where do I look this id up" into "read this off the daemon's own disk". The guard is here now
 * rather than left to the service, because widening a schema later is a wire change and narrowing
 * one is a break.
 */
export const PluginInstallSourceRegistry = z.object({
  kind: z.literal("registry"),
  registry: z.string().url().max(2048).regex(/^https?:\/\//),
  pluginId: PluginId,
  version: PluginVersion,
});
export type PluginInstallSourceRegistryMsg = z.infer<typeof PluginInstallSourceRegistry>;
/**
 * Download a package archive from a URL the person pasted. `http`/`https` only: the daemon fetches
 * this itself, so a scheme it would hand to some other handler (`file:`, and anything a URL parser
 * admits that a fetch stack might resolve locally) is a way to make the daemon read its own disk
 * through a field that reads like a download.
 */
export const PluginInstallSourceUrl = z.object({
  kind: z.literal("url"),
  url: z.string().url().max(2048).regex(/^https?:\/\//),
});
export type PluginInstallSourceUrlMsg = z.infer<typeof PluginInstallSourceUrl>;
/**
 * Install from an archive already on the daemon's disk — how a plugin author tries a build without
 * publishing it. Any non-empty string, deliberately: the caller is naming a file on the machine
 * they are installing to, in that machine's own path grammar, and no one syntax covers a Windows
 * drive letter, a UNC share and a POSIX path without either rejecting something legal or
 * pretending to a safety it cannot deliver. So this field is *unvalidated* here, and the daemon is
 * what resolves it and applies the caller's share role — a relative path resolves against the
 * daemon's cwd, which is why a caller should send an absolute one.
 *
 * Contrast `PluginPackageDirectory`, which names a place the daemon *owns* and is constrained for
 * exactly the reason this one cannot be: the daemon, not the caller, decides what is under a root
 * it controls.
 */
export const PluginInstallSourcePath = z.object({
  kind: z.literal("path"),
  path: z.string().min(1).max(4096),
});
export type PluginInstallSourcePathMsg = z.infer<typeof PluginInstallSourcePath>;

// One exported const per branch, for the reason `PluginContribution` gives: an inline object
// literal emits as an anonymous JSON Schema object a struct generator has no name for.
export const PluginInstallRequest = z.discriminatedUnion("kind", [
  PluginInstallSourceRegistry,
  PluginInstallSourceUrl,
  PluginInstallSourcePath,
]);
export type PluginInstallRequestMsg = z.infer<typeof PluginInstallRequest>;

/**
 * Install a package onto a machine. `requestId` is required rather than optional, unlike the
 * roster's read: an install takes long enough that the client has to be able to match the answer
 * to the attempt, and a second install started meanwhile must not settle the first one's promise.
 *
 * The reply is the roster (`machine.plugins.result`), so a caller learns what it now has rather
 * than only that something happened.
 */
export const MachinePluginsInstallCmd = z.object({
  type: z.literal("machine.plugins.install"),
  machineId: MachineId,
  source: PluginInstallRequest,
  requestId: RequestId,
});
export type MachinePluginsInstallCmdMsg = z.infer<typeof MachinePluginsInstallCmd>;

/**
 * One package directory, **relative to the daemon's plugins root**: a sequence of plain segments,
 * each starting with a letter or a digit, so it can be neither absolute (`/x`, `C:/x`) nor a
 * traversal (`../x`, `a/../b`) nor a dotfile, and empty segments (`a//b`) are out too.
 *
 * The grammar buys two things, and the second is the point. A caller cannot name a place outside
 * the root — but also, the daemon holding to this shape means it **never has an absolute path to
 * send back**. A review found the roster shipping the daemon's own absolute package paths to every
 * relay role, which handed anyone who could read a roster the machine's username and the shape of
 * its checkout; a root-relative name is the fix, and it is a fix only while nothing is allowed to
 * widen this regex back into "any string that happens to be under the root".
 */
export const PluginPackageDirectory = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/);

/**
 * Remove an installed package. Named either by `pluginId` — remove whatever provides that id — or
 * by `directory`, which is how a caller removes one of two installed versions, or a package so
 * broken the daemon could not read an id out of it (`MachinePluginBroken` reports a directory for
 * exactly that reason). Exactly one of the two: see `validateUninstall`.
 *
 * A bundled package cannot be uninstalled; the daemon refuses that rather than deleting out of its
 * own install tree.
 */
export const MachinePluginsUninstallCmd = z.object({
  type: z.literal("machine.plugins.uninstall"),
  machineId: MachineId,
  pluginId: PluginId.optional(),
  directory: PluginPackageDirectory.optional(),
  requestId: RequestId,
});
export type MachinePluginsUninstallCmdMsg = z.infer<typeof MachinePluginsUninstallCmd>;

/**
 * The one cross-field rule an uninstall has: exactly one of `pluginId` and `directory`. Neither
 * names nothing; both could name two different packages, and a daemon guessing which the caller
 * meant would delete by coin flip.
 *
 * A function beside the schema rather than a `.superRefine` on it, for the reason
 * `validatePluginManifest` gives: a refinement is invisible to the JSON Schema emitter, and the
 * emit is fenced — `schema/fence.test.ts` makes every refinement pay for itself by being
 * transcribed into `refinements.json`, fuzzed and vectored, and the generated Rust struct would
 * still carry both fields as `Option` whatever the rule said. The daemon applies this rule in
 * Rust; a client can apply it here before sending. Run it after `MachinePluginsUninstallCmd.parse`,
 * never instead of it.
 */
export const validateUninstall = (cmd: MachinePluginsUninstallCmdMsg): string[] => {
  const named = [cmd.pluginId, cmd.directory].filter((value) => value !== undefined).length;
  if (named === 1) return [];
  return [
    named === 0
      ? "an uninstall must name either a pluginId or a directory"
      : "an uninstall must name either a pluginId or a directory, not both",
  ];
};

// -------------------------------------------------------------------------------------------------
// The registry (spec 2026-09-08 §4.3)
// -------------------------------------------------------------------------------------------------

/**
 * # The registry's wire shapes
 *
 * Everything below describes the JSON `services/api/internal/registry` answers with. It lives in the
 * protocol rather than in the client because three ends read it — the Store, `cadre plugin publish`
 * (through the generated Rust), and the daemon's `registry` install source — and a shape each of
 * them described for itself would be three descriptions of one contract.
 *
 * `packages/protocol/fixtures/registry-catalog.json` is one worked example of each document.
 * `catalog_test.go` holds the Go structs to it and `plugins.catalog.test.ts` holds these types to
 * the same bytes, so neither language is the sole author of the shape.
 *
 * Two conventions run through all of it:
 *
 * - **Optional is omitted, never emptied.** A package with no description carries no `description`
 *   key rather than `""`, and one with no icon file carries no `iconUrl` rather than a URL that
 *   404s. Every optional string below therefore has a `.min(1)`, which is what makes the convention
 *   enforced rather than merely documented.
 * - **Every URL in a response is root-relative** ({@link PluginRegistryPath}). The service sits
 *   behind Caddy and cannot know the origin it is reached at, so a URL it built from `Host` would be
 *   one an attacker sets; the client joins these onto the registry URL it was configured with.
 */

/**
 * The registry a fresh install browses, and the value Settings › Connection starts at.
 *
 * The official deployment's **origin**, not a route: the paths this file's documents carry already
 * begin `/registry/v1`, and the client joins them onto this. It is the same origin the official
 * relay answers on, because Caddy path-splits `/registry/v1/*` off to `cadre-registry` (spec §4.1)
 * rather than giving the registry a name of its own.
 *
 * A constant rather than a build-time define, unlike `OFFICIAL_RELAY_URL`: a self-hosted fork points
 * its *setting* at its own registry, and until it does, a working public catalog is a better first
 * run than an empty one. The dev stack's `http://localhost:8792` is that setting's value on this
 * machine — never this default, which no test environment should be able to reach for by accident.
 */
export const DEFAULT_REGISTRY_URL = "https://cadre.tc-imba.com";

/**
 * Where every route in §4.3 lives, relative to {@link DEFAULT_REGISTRY_URL} or to whatever base the
 * Registry URL setting names.
 *
 * A path rather than an origin, and here rather than in each client, because three ends build
 * requests against it — the Store, the daemon's `registry` install source, and `cadre plugin
 * publish` — and `registry.RoutePrefix` in Go builds every URL a *response* carries from the same
 * string. Four transcriptions of `/registry/v1` would be three chances to disagree with Caddy's
 * `@registry` matcher, which is the one that decides which container answers.
 */
export const PLUGIN_REGISTRY_ROUTE_PREFIX = "/registry/v1";

/**
 * A URL in a registry response: **root-relative, and only root-relative.**
 *
 * The grammar is a security boundary and not a tidiness rule. A client joins these onto its
 * configured base, and `new URL(path, base)` resolves `//evil.example/x` to *another origin*
 * entirely — so a registry (or anything that can answer as one) could redirect an icon, or the
 * address the Store shows for a download, at a host the user never configured. `/\evil.example` is
 * the same trick through a separator some URL parsers normalise to `/`. Refusing both here means the
 * join never has to be the thing that notices, and the refusal happens at the parse, before any
 * value reaches a page.
 *
 * A backslash is refused **anywhere**, not merely as the second character. Browsers normalise `\` to
 * `/` in a URL path, so `/a/..\..\b` is a traversal wearing a separator this grammar would otherwise
 * admit; the registry never emits one either, since `url.PathEscape` writes it `%5C`. What this
 * cannot express is a `..` *segment* — forbidding a substring needs a lookahead, and the whole point
 * of the paragraph below is that this pattern must not have one — so that check lives at the join,
 * in `registryClient.resolveUrl`, where a path becomes an address.
 *
 * Control characters are out for the same reason a header is not built from user input: a newline in
 * a value that ends up in a request line is a request the client did not write. So are spaces and
 * everything above ASCII: a registry path is built from a plugin id, a version and a platform, all
 * three of which are `[a-z0-9.-]` grammars, so anything else in one is something that did not come
 * from the routes this client knows.
 *
 * **Spelled with character classes rather than the obvious `(?![/\\])` lookahead**, which is not a
 * stylistic choice: this pattern is emitted into `protocol.schema.json`, which the registry itself
 * compiles with `santhosh-tekuri/jsonschema` over Go's RE2 and `crates/cadre-protocol` compiles
 * through Rust's `regex` — neither of which has lookahead, and **one uncompilable pattern fails the
 * whole artifact**, not just its own `$def`. The lookahead spelling passed every zod test in this
 * package and made every publish in the registry answer `422`. `portability.test.ts` fences the
 * construct now so the next one is caught in milliseconds rather than in another language.
 */
export const PluginRegistryPath = z
  .string()
  .min(1)
  .max(2048)
  // The `\[` escapes are not useless: this pattern is emitted into the JSON Schema and compiled by
  // the Go and Rust validators too, and Rust's `regex` reads a bare `[` inside a class as a nested one.
  // eslint-disable-next-line no-useless-escape
  .regex(/^\/(?:[!-.0-\[\]-~][!-\[\]-~]*)?$/);

/**
 * A claimed namespace: the half of a `publisher.name` id before the dot.
 *
 * Held to `PluginId`'s own segment grammar rather than a looser one, because the name becomes the
 * prefix of every id it owns — a name `PluginId` cannot spell would be a namespace nothing could be
 * published under. `publisherName` in `services/api/internal/registry/auth.go` is this regex.
 */
export const PluginPublisherName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

/** One claimed namespace: the body of `POST /publishers` and one element of `GET /publishers/mine`. */
export const PluginPublisher = z.object({
  name: PluginPublisherName,
  createdAt: Timestamp,
});
export type PluginPublisherMsg = z.infer<typeof PluginPublisher>;

/**
 * One installable release, as the catalog lists it.
 *
 * The same three fields serve a row's `latest` and each line of a detail's `versions`, and the Go
 * side spells them as two identical structs (`CatalogLatest`, `CatalogVersionSummary`). One schema
 * here rather than two, because a difference between them would be a difference nothing in either
 * language could justify; if one ever gains a field the other does not, this splits.
 *
 * `engines` rides along so the update check can decide compatibility from a catalog page alone,
 * without fetching a version document per row.
 */
export const PluginCatalogRelease = z.object({
  version: PluginVersion,
  engines: PluginEngines,
  publishedAt: Timestamp,
});
export type PluginCatalogReleaseMsg = z.infer<typeof PluginCatalogRelease>;

/** One row of the catalog list. */
export const PluginCatalogEntry = z.object({
  id: PluginId,
  publisher: PluginPublisherName,
  displayName: z.string().min(1).max(200),
  /** The manifest's, omitted when the package ships none. */
  description: z.string().min(1).max(2000).optional(),
  /**
   * `GET /plugins/{id}/icon`, omitted when the latest version ships no icon file — so a client draws
   * the contribution-kind fallback rather than a broken image.
   */
  iconUrl: PluginRegistryPath.optional(),
  latest: PluginCatalogRelease,
});
export type PluginCatalogEntryMsg = z.infer<typeof PluginCatalogEntry>;

/** One page of the catalog list. */
export const PluginCatalogPage = z.object({
  /** Never null: a client mapping over it must not have to check. */
  entries: z.array(PluginCatalogEntry),
  /**
   * Absent on the last page, which is the only way to say "there is no more" that a client cannot
   * mistake for "start again". Opaque — a client passes it back and never reads it.
   */
  nextCursor: z.string().min(1).max(512).optional(),
});
export type PluginCatalogPageMsg = z.infer<typeof PluginCatalogPage>;

/** `GET /plugins/{id}`: the plugin, its publisher, and every non-yanked version. */
export const PluginCatalogDetail = z.object({
  id: PluginId,
  publisher: PluginPublisherName,
  displayName: z.string().min(1).max(200),
  description: z.string().min(1).max(2000).optional(),
  iconUrl: PluginRegistryPath.optional(),
  /**
   * Absent when every version is yanked — a plugin still addressable by exact version, with nothing
   * new to install. A *Get* button reads this rather than `versions[0]`.
   */
  latest: PluginCatalogRelease.optional(),
  versions: z.array(PluginCatalogRelease),
});
export type PluginCatalogDetailMsg = z.infer<typeof PluginCatalogDetail>;

/**
 * One platform's archive.
 *
 * `url` is the **download route**, not a presigned URL, and {@link PluginRegistryPath} is what makes
 * that checkable: a presigned GET expires in minutes while a catalog response is cacheable for
 * longer and a client may hold one longer still, so the address is stable and the deadline lives
 * inside the `302` the download route answers.
 */
export const PluginCatalogAsset = z.object({
  platform: PluginPlatform,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /**
   * Bounded at `Number.MAX_SAFE_INTEGER`, not because an archive could approach it — the registry
   * refuses anything over 256 MiB — but because Go writes an `int64` and JavaScript reads every JSON
   * number as a double. Past 2^53 the value a client holds is not the value that was sent, and
   * `z.number().int()` alone admits that silently. The cap is the representable range rather than
   * the service's own limit, so raising the publish cap does not blank the catalog.
   */
  sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  url: PluginRegistryPath,
});
export type PluginCatalogAssetMsg = z.infer<typeof PluginCatalogAsset>;

/**
 * `GET /plugins/{id}/versions/{version}`: the manifest exactly as it was published, and what there
 * is to download.
 *
 * `manifest` is the full {@link PluginManifest} rather than an opaque object, and the two ends agree
 * on that grammar by construction: `services/api/internal/registry/manifest_schema.go` validates
 * every publish against a byte-identical copy of `schema/generated/protocol.schema.json`, held equal
 * to it by its own test. So a manifest this refuses is one the registry should never have stored.
 */
export const PluginCatalogVersion = z.object({
  id: PluginId,
  version: PluginVersion,
  manifest: PluginManifest,
  assets: z.array(PluginCatalogAsset),
  /**
   * On the wire because this route answers for a yanked version — an existing install resolves by
   * exact version and must keep working — and a client that is *choosing* a version needs to know it
   * is not being offered one that was withdrawn.
   */
  yanked: z.boolean(),
  publishedAt: Timestamp,
});
export type PluginCatalogVersionMsg = z.infer<typeof PluginCatalogVersion>;

/** What a successful `PUT .../versions/{version}` reports. */
export const PluginPublishResult = z.object({
  id: PluginId,
  version: PluginVersion,
  platform: PluginPlatform,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sizeBytes: z.number().int().nonnegative(),
  url: PluginRegistryPath,
  publishedAt: Timestamp,
});
export type PluginPublishResultMsg = z.infer<typeof PluginPublishResult>;

/**
 * What a yank and an unpublish report. Both carry *when* rather than answering a bare `204`, because
 * both verbs are idempotent-shaped and a publisher retrying one needs to see the timestamp that was
 * recorded.
 */
export const PluginYankResult = z.object({
  id: PluginId,
  version: PluginVersion,
  yankedAt: Timestamp,
});
export type PluginYankResultMsg = z.infer<typeof PluginYankResult>;

export const PluginUnpublishResult = z.object({
  id: PluginId,
  unpublishedAt: Timestamp,
});
export type PluginUnpublishResultMsg = z.infer<typeof PluginUnpublishResult>;

/**
 * Every refusal's body.
 *
 * Deliberately the relay's two-key shape (`auth.writeJSONError`'s `{"error":...}`): the three
 * services sit behind one origin, so a client cannot tell which answered and must not have to parse
 * two error vocabularies. Bounded, because it is a remote service's string and it reaches a screen.
 */
export const PluginRegistryRefusal = z.object({
  error: z.string().min(1).max(2000),
});
export type PluginRegistryRefusalMsg = z.infer<typeof PluginRegistryRefusal>;
