import { z } from "zod";
import { PLUGIN_SCOPE_LEVELS } from "./plugin-anchors.js";
import { MachineId, RequestId, SessionId } from "./primitives.js";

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
 * Bounded, unlike `MachineId`/`SessionId`: a plugin id comes from a bundled manifest rather than
 * the daemon's session-id generator. `min(1)` keeps "absent" out of band; `max(128)` prevents an
 * invalid manifest from carrying an unbounded string through every local message that names it.
 */
export const PluginId = z.string().min(1).max(128);

/**
 * What a plugin may do once enabled. Closed rather than an open enum (contrast
 * `open-enum.ts`): a permission is enforced, not merely displayed, so a value this build does
 * not recognise must be refused rather than carried through — the opposite tradeoff from a
 * cosmetic field like `InjectedSpan.kind`. `downloads` lets an editor frame save files from its
 * own document; it is the one permission that changes the frame's `sandbox` attribute.
 */
export const PluginPermission = z.enum(["network", "storage", "downloads"]);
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
/** Where the host loads a UI contribution's code from, relative to the plugin's own bundle. */
export const PluginEntry = z.string().min(1).max(512);
/**
 * One running instantiation of a contribution — an open editor tab, a mounted widget — as
 * distinct from the contribution itself. A contribution is declared once in a manifest; a
 * person can open several of it at once, and a call, result, error or chunk has to say which
 * one it belongs to for the same reason a browser tab has an id and a window does not.
 */
export const PluginInstanceId = z.string().min(1).max(128);

/** How an editor's document is hosted: a plain sandboxed iframe, or one that also carries a host-managed native view. */
export const PluginFrameKind = z.enum(["iframe", "native"]);
export type PluginFrameKindMsg = z.infer<typeof PluginFrameKind>;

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

/** What runs a service: a supervised Node child, or code inside the daemon itself. */
export const PluginServiceRuntime = z.enum(["node", "daemon"]);
export type PluginServiceRuntimeMsg = z.infer<typeof PluginServiceRuntime>;

/** A background capability the daemon can route a `plugin.call` to; it has no UI of its own. */
export const PluginContributionService = z.object({
  kind: z.literal("service"),
  id: PluginContributionId,
  name: PluginContributionTitle,
  scope: PluginScope,
  /** `daemon` services need no Node runtime; absent means `node`. */
  runtime: PluginServiceRuntime.optional(),
});
export type PluginContributionServiceMsg = z.infer<typeof PluginContributionService>;

// One exported const per branch, as every other discriminated union in the barrel declares
// them: an anonymous object literal inline in the union emits as an inline JSON Schema object,
// which a struct generator has no name to give. See schema/unions.test.ts.
export const PluginContribution = z.discriminatedUnion("kind", [
  PluginContributionEditor,
  PluginContributionWidget,
  PluginContributionTheme,
  PluginContributionService,
]);
export type PluginContributionMsg = z.infer<typeof PluginContribution>;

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
  labels: z.record(z.string().min(1).max(200)).optional(),
});
export type PluginSettingOptionMsg = z.infer<typeof PluginSettingOption>;
export const PluginSettingField = z.object({
  key: PluginSettingKey,
  kind: z.enum(["text", "secret", "select"]),
  label: z.string().min(1).max(200),
  labels: z.record(z.string().min(1).max(200)).optional(),
  description: z.string().min(1).max(500).optional(),
  descriptions: z.record(z.string().min(1).max(500)).optional(),
  placeholder: z.string().min(1).max(200).optional(),
  /** `select` only: the choices, in display order. */
  options: z.array(PluginSettingOption).optional(),
});
export type PluginSettingFieldMsg = z.infer<typeof PluginSettingField>;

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

export const PluginManifest = z.object({
  id: PluginId,
  name: z.string().min(1).max(200),
  version: z.string().min(1).max(64),
  description: z.string().min(1).max(2000).optional(),
  permissions: z.array(PluginPermission),
  contributions: z.array(PluginContribution),
  settings: z.array(PluginSettingField).optional(),
  /** Absent: the client draws its fallback for the plugin's first contribution kind. */
  icon: PluginIcon.optional(),
});
export type PluginManifestMsg = z.infer<typeof PluginManifest>;

/** One plugin as a machine reports it: its manifest, and whether it is currently enabled there. */
export const MachinePluginState = z.object({
  manifest: PluginManifest,
  enabled: z.boolean(),
});
export type MachinePluginStateMsg = z.infer<typeof MachinePluginState>;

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
  values: z.record(z.string().max(2000)),
  secrets: z.record(z.string().max(4000).nullable()).optional(),
  requestId: RequestId.optional(),
});
export type MachinePluginsConfigWriteCmdMsg = z.infer<typeof MachinePluginsConfigWriteCmd>;

/** The state after a read or a successful write. Only declared settings are reported. */
export const MachinePluginsConfigResult = z.object({
  type: z.literal("machine.plugins.config.result"),
  machineId: MachineId,
  pluginId: PluginId,
  requestId: RequestId.optional(),
  values: z.record(z.string()),
  secretsSet: z.array(PluginSettingKey),
});
export type MachinePluginsConfigResultMsg = z.infer<typeof MachinePluginsConfigResult>;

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
});
export type MachinePluginsResultMsg = z.infer<typeof MachinePluginsResult>;
