import { z } from "./zod.js";
import { openEnum, type OpenEnum } from "./open-enum.js";
import type { Vendor } from "./primitives.js";

/**
 * # Provider descriptors: what CADRE knows about an agent integration, in one record
 *
 * Stage 4 of `docs/superpowers/specs/2026-10-13-plugin-composition-and-agent-providers.md`
 * ("Provider registry"). Before this file, the facts about Claude, Codex and Gemini were spread
 * over a dozen per-vendor tables — labels in eight client components, install URLs and login
 * commands on the home page, the mode table, the model-switch and MCP re-query flags here in the
 * protocol, and `vendor === "gemini"` literals wherever a control had to be gated. Each one was a
 * place a new provider would have had to be added by hand, and each one could disagree with its
 * neighbours.
 *
 * A **descriptor** is all of those facts for one provider. The built-in table below,
 * {@link PROVIDERS}, is the source of truth for the three bundled providers; the older
 * `binding.ts` exports (`vendorCanSetModel`, `vendorCanRunMode`, `endpointEnv`, …) are thin wrappers
 * over it, and the client reads labels and capabilities through it instead of keeping copies.
 *
 * ## Identity: provider, driver, model
 *
 * - **`providerId`** names an integration. For the built-ins it equals the legacy {@link Vendor}
 *   wire value, which is how sessions, bindings and archives still name them. A future
 *   third-party provider (Stage 6) gets a namespaced id and is **never** added to `Vendor`:
 *   that enum stays closed, and every peer validates it strictly.
 * - **A driver** names *how* the provider runs: Claude's SDK host, its (Preview-gated) PTY wrapper,
 *   and its read-only transcript mirror are three drivers of **one** provider, not three providers.
 *   Driver ids are the daemon's adapter ids (`claude`, `claude-pty`, `claude-tail`, …), so the daemon
 *   resolves a default spawn and a mirror tailer from this table rather than from ad-hoc matches.
 * - **A model id** stays what it was — the catalogue here holds aliases and the 1M-context floor,
 *   not the model list itself, which remains `BUILTIN_MODELS` plus the machine's harvest.
 *
 * ## On the wire
 *
 * {@link ProviderDescriptor} is a schema because a daemon advertises it — optionally — on each
 * `MachineProvider` row of `machine.providers.result`. It is **additive**: an older daemon sends no
 * descriptor and a client falls back to this built-in table; an older client's zod strips the key.
 * Every enum-like field inside is an open string rather than a closed `z.enum`, so a descriptor a
 * newer daemon writes can never make an older client drop the whole providers row.
 *
 * ## The Rust mirror
 *
 * `crates/cadre-protocol/src/providers.rs` is a hand-written copy (a data table cannot ride the
 * zod → JSON Schema → Rust pipeline), and it is fenced: {@link PROVIDERS} is emitted verbatim as
 * `schema/generated/providers.json`, `schema/generated.test.ts` keeps that file current, and
 * `crates/cadre-protocol/tests/providers_fresh.rs` compares the Rust table against its bytes.
 * Edit this file first, run `pnpm --filter @cadre/protocol generate`, then mirror the change.
 */

/**
 * What a driver is for.
 *
 * - `session` — it executes a conversation CADRE starts or adopts (`session.spawn`, awaken, rebind).
 * - `mirror` — it **reads** a transcript the vendor wrote for its own resume feature, for discovery.
 *   Never spawnable: a mirror driver is handed to discovery, not registered with the spawn registry.
 *
 * Open, so a kind a later build adds (a worker driver, an archive reader) reaches an older client as
 * a word rather than as a parse failure.
 */
export const PROVIDER_DRIVER_KINDS = ["session", "mirror"] as const;
export const ProviderDriverKind = openEnum(PROVIDER_DRIVER_KINDS);
export type ProviderDriverKind = OpenEnum<(typeof PROVIDER_DRIVER_KINDS)[number]>;

/**
 * How a provider driver executes.
 *
 * - `daemon` — compiled into `cadred` (legacy built-ins, transcript mirrors, and Preview-gated PTY).
 * - `native` — a supervised native executable inside the plugin package (`bin/<name>`, with `.exe`
 *   appended on Windows), driven over `cadre-provider-ipc`.
 *
 * Absent defaults to `daemon` for backwards compatibility with older manifests.
 */
export const ProviderDriverRuntime = z.enum(["daemon", "native"]);
export type ProviderDriverRuntimeMsg = z.infer<typeof ProviderDriverRuntime>;

/**
 * A native provider worker's entry path inside its plugin package: one file name under `bin/`,
 * without a platform executable extension (`.exe` is appended on Windows) so `manifest.json` stays
 * identical across platforms.
 */
export const ProviderDriverEntry = z.string().regex(/^bin\/[A-Za-z0-9._-]+$/);

/** One way a provider runs. See the file header on identity. */
export const ProviderDriver = z.object({
  /** The daemon's adapter id for this driver — what `session.spawn`'s `adapter` names. */
  id: z.string().min(1),
  kind: ProviderDriverKind,
  /**
   * The `SessionMode` a `session` driver executes in (`sdk`, `pty`, `acp`). Absent for a mirror,
   * which executes nothing. A plain string on the wire, not `SessionMode`, for the tolerance the
   * file header promises: a mode a newer daemon names must not fail an older client's parse.
   */
  mode: z.string().min(1).optional(),
  /**
   * Whether this build ships the driver **enabled**. `false` is a driver whose code exists and is
   * deliberately not registered — Claude's PTY wrapper, behind ACP alignment design D9's Preview gate.
   * Only enabled `session` drivers contribute to `vendorCanRunMode`.
   */
  enabled: z.boolean(),
  /** How this driver executes; absent means `daemon`. */
  runtime: ProviderDriverRuntime.optional(),
  /** Relative path under `bin/` for a `native` driver binary (without `.exe`). */
  entry: ProviderDriverEntry.optional(),
});
export type ProviderDriver = z.infer<typeof ProviderDriver>;

/** The program a provider launches, and the variable that overrides where CADRE finds it. */
export const ProviderExecutableSpec = z.object({
  /** The command a person types, without a platform extension (`claude`, `codex`, `gemini`). */
  command: z.string().min(1),
  /** The `CADRE_*_PATH` variable the daemon's resolver reads. */
  envVar: z.string().min(1),
});
export type ProviderExecutableSpec = z.infer<typeof ProviderExecutableSpec>;

/**
 * What a provider can do — **only the facts some code actually branches on**, each named after
 * the behaviour it gates rather than after a vendor.
 *
 * These are *static possibilities*: what the integration supports at all. Whether a particular
 * machine can do it right now is still the machine's advertisement (`adapters`, `capabilities`,
 * `unavailable`, `probe`), exactly as before. Every field is optional on the wire and **absent means
 * `false`**: a capability nobody claimed is one a client must not offer.
 */
export const ProviderCapabilities = z.object({
  /** The model can change on a live session with no restart (`session.setModel` at `T0`). */
  setsModel: z.boolean().optional(),
  /** The MCP roster can be re-queried on a running session. */
  requeriesMcp: z.boolean().optional(),
  /** The vendor has its own plan mode, so `PermissionMode` `plan` is offerable. */
  planMode: z.boolean().optional(),
  /**
   * The vendor can route approvals to a reviewer of its own (Codex's `auto_review`, Claude's `auto`
   * mode), so `PermissionMode` `auto` ("Approve for me") is offerable.
   */
  autoApproval: z.boolean().optional(),
  /** A conversation can be branched (forked or seeded) from a point in its transcript. */
  branching: z.boolean().optional(),
  /**
   * A native fork must stay in the source session's folder: the vendor keys its transcript store by
   * working directory, so a fork elsewhere cannot find the conversation and is seeded instead.
   */
  forkNeedsSameFolder: z.boolean().optional(),
  /**
   * The transcript is a DAG whose rewinds can leave abandoned drafts, so a partial (seamed) read
   * carries the caveat that an earlier rewind may not be visible.
   */
  rewindCaveat: z.boolean().optional(),
  /** CADRE reads this vendor's own settings file (and so can report who it is signed in as). */
  readsSettingsFile: z.boolean().optional(),
  /** The vendor runs a shared app-server the owner can restart from the Providers page. */
  appServerRestart: z.boolean().optional(),
  /** Prompt enhancement can run on this provider (the daemon's `prompt_enhance::supported`). */
  promptEnhancement: z.boolean().optional(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilities>;

/**
 * The model facts that used to live in frontend vendor tables (`modelIdentity.ts`).
 *
 * Not the model list: that is `BUILTIN_MODELS` (its own committed artifact) merged with the
 * machine's harvest. This is what the client needs to *interpret* a list.
 */
export const ProviderModelCatalog = z.object({
  /** Short alias → the complete id it is believed to resolve to. A proposal, never a name. */
  aliases: z.record(z.string(), z.string()).optional(),
  /** Floor ids CADRE claims a `[1m]` sibling for when the harvest has not said. */
  longContext: z.array(z.string().min(1)).optional(),
});
export type ProviderModelCatalog = z.infer<typeof ProviderModelCatalog>;

/** The CLI build range CADRE was tested against, where one is recorded. */
export const ProviderCliVersion = z.object({
  /**
   * The oldest build this CADRE supports — the version its wire contract was recorded against
   * (`RECORDED_AGAINST` in the Rust driver). An older CLI still starts, with a warning.
   */
  minimum: z.string().min(1).optional(),
});
export type ProviderCliVersion = z.infer<typeof ProviderCliVersion>;

/** Everything CADRE knows about one agent provider. See the file header. */
export const ProviderDescriptor = z.object({
  /** The integration's id. Equals the legacy `Vendor` value for the built-ins. */
  providerId: z.string().min(1),
  /** The product name as the UI shows it, untranslated (a proper noun in every language). */
  label: z.string().min(1),
  /**
   * The product name as a refusal sentence spells it — `Gemini CLI` where the UI says `Gemini`,
   * because a refusal is telling somebody which program to install.
   */
  productName: z.string().min(1),
  /** Offered, but not yet stood behind: drawn with the Experimental chip. Absent means `false`. */
  experimental: z.boolean().optional(),
  /** Offered by the new-chat picker and as a branch/fork target. Absent means `false`. */
  newChat: z.boolean().optional(),
  drivers: z.array(ProviderDriver),
  executable: ProviderExecutableSpec.optional(),
  /** The vendor's own install page, opened in the system browser. CADRE installs nothing. */
  installUrl: z.string().min(1).optional(),
  /** The command that signs the vendor in, handed to the user rather than run. */
  loginCommand: z.string().min(1).optional(),
  /** The variable the vendor reads for its API base URL — what a binding's `endpoint` sets. */
  endpointEnv: z.string().min(1).optional(),
  capabilities: ProviderCapabilities,
  models: ProviderModelCatalog.optional(),
  cliVersion: ProviderCliVersion.optional(),
  /**
   * The arguments that make the vendor's own CLI update itself in place (`claude update`,
   * `codex update`), read off each CLI's `--help`. Absent for a vendor with no such command, which
   * then offers only its install page.
   */
  cliUpdate: z.array(z.string().min(1)).optional(),
});
export type ProviderDescriptor = z.infer<typeof ProviderDescriptor>;

/**
 * A built-in descriptor: the wire shape with every field CADRE relies on made required, so the
 * table below cannot leave a capability unstated by accident. Assignable to
 * {@link ProviderDescriptor}.
 */
export interface BuiltinProviderDescriptor extends ProviderDescriptor {
  providerId: Vendor;
  experimental: boolean;
  newChat: boolean;
  drivers: Array<ProviderDriver & { kind: (typeof PROVIDER_DRIVER_KINDS)[number] }>;
  executable: ProviderExecutableSpec;
  installUrl: string;
  loginCommand: string;
  endpointEnv: string;
  capabilities: Required<ProviderCapabilities>;
  models: Required<ProviderModelCatalog>;
}

/** The Codex CLI version recorded by the daemon's app-server contract. */
export const CODEX_CLI_MINIMUM = "0.173.0";

/**
 * The three bundled providers. **The source of truth** for every per-vendor fact listed in
 * {@link ProviderDescriptor}; see the comments in `binding.ts` (on `vendorCanRunMode`,
 * `vendorCanSetModel`, `vendorCanRequeryMcp`, `endpointEnv`) and in the client's `modelIdentity.ts`
 * for the measurements behind each value — they were written there first, and moved here unchanged.
 *
 * Keyed by `Vendor` so the compiler insists on an entry for every legacy vendor; iterate with
 * {@link PROVIDER_IDS} for a stable order.
 */
export const PROVIDERS: Readonly<Record<Vendor, BuiltinProviderDescriptor>> = {
  claude: {
    providerId: "claude",
    label: "Claude",
    productName: "Claude",
    experimental: false,
    newChat: true,
    drivers: [
      { id: "claude", kind: "session", mode: "sdk", enabled: true, runtime: "native", entry: "bin/cadre-provider-claude" },
      // D9's Preview gate: the PTY wrapper is retained, not registered. Re-enabling it is this flag.
      { id: "claude-pty", kind: "session", mode: "pty", enabled: false },
      { id: "claude-tail", kind: "mirror", enabled: true },
    ],
    executable: { command: "claude", envVar: "CADRE_CLAUDE_PATH" },
    installUrl: "https://docs.claude.com/en/docs/claude-code/setup",
    loginCommand: "claude auth login",
    endpointEnv: "ANTHROPIC_BASE_URL",
    capabilities: {
      setsModel: true,
      requeriesMcp: false,
      planMode: true,
      autoApproval: true,
      branching: true,
      forkNeedsSameFolder: true,
      rewindCaveat: true,
      readsSettingsFile: true,
      appServerRestart: false,
      promptEnhancement: true,
    },
    models: {
      // None: what an alias runs is the CLI's answer (`MachineModel.resolvedModel`), never a table.
      aliases: {},
      longContext: [],
    },
    cliVersion: { minimum: "2.1.218" },
    cliUpdate: ["update"],
  },
  codex: {
    providerId: "codex",
    label: "Codex",
    productName: "Codex",
    experimental: false,
    newChat: true,
    drivers: [
      { id: "codex-app-server", kind: "session", mode: "sdk", enabled: true, runtime: "native", entry: "bin/cadre-provider-codex" },
      { id: "codex-tail", kind: "mirror", enabled: true },
    ],
    executable: { command: "codex", envVar: "CADRE_CODEX_PATH" },
    installUrl: "https://github.com/openai/codex",
    loginCommand: "codex login",
    endpointEnv: "OPENAI_BASE_URL",
    capabilities: {
      setsModel: false,
      requeriesMcp: true,
      planMode: false,
      autoApproval: true,
      branching: true,
      forkNeedsSameFolder: false,
      rewindCaveat: false,
      readsSettingsFile: true,
      appServerRestart: true,
      promptEnhancement: true,
    },
    models: { aliases: {}, longContext: [] },
    cliVersion: { minimum: CODEX_CLI_MINIMUM },
    cliUpdate: ["update"],
  },
  gemini: {
    providerId: "gemini",
    label: "Antigravity",
    productName: "Antigravity CLI",
    experimental: true,
    newChat: true,
    drivers: [
      { id: "gemini-acp", kind: "session", mode: "acp", enabled: true, runtime: "native", entry: "bin/cadre-provider-gemini" },
      { id: "gemini-tail", kind: "mirror", enabled: true },
    ],
    executable: { command: "agy", envVar: "CADRE_GEMINI_PATH" },
    installUrl: "https://antigravity.google/docs/getting-started",
    // Antigravity prompts for login on first run, so the command is the binary.
    loginCommand: "agy",
    endpointEnv: "GOOGLE_GEMINI_BASE_URL",
    capabilities: {
      setsModel: false,
      requeriesMcp: false,
      planMode: false,
      autoApproval: false,
      branching: false,
      forkNeedsSameFolder: false,
      rewindCaveat: false,
      readsSettingsFile: false,
      appServerRestart: false,
      promptEnhancement: false,
    },
    models: { aliases: {}, longContext: [] },
    cliUpdate: ["update"],
  },
};

/** Every built-in provider id, in the order every list of them is drawn. */
export const PROVIDER_IDS: readonly Vendor[] = ["claude", "codex", "gemini"];

/**
 * The built-in descriptor for `vendor`, or `undefined` for anything this build does not know —
 * including `undefined` itself and a string a newer peer sent.
 *
 * Takes a `string` on purpose: most call sites hold a `session.vendor` that may be absent, and the
 * old tables were indexed the same way (`VENDOR_LABELS[session?.vendor ?? ""] ?? …`), so an unknown
 * provider falls through to the caller's own fallback exactly as it did.
 */
export function providerDescriptor(vendor: string | undefined): BuiltinProviderDescriptor | undefined {
  if (vendor === undefined || !Object.prototype.hasOwnProperty.call(PROVIDERS, vendor)) return undefined;
  return PROVIDERS[vendor as Vendor];
}

/** The UI label for `vendor`, or `undefined` when this build does not know it. */
export function providerLabel(vendor: string | undefined): string | undefined {
  return providerDescriptor(vendor)?.label;
}

/** Does `vendor` claim `capability`? Unknown providers and unclaimed capabilities answer `false`. */
export function providerCan(vendor: string | undefined, capability: keyof ProviderCapabilities): boolean {
  return providerDescriptor(vendor)?.capabilities[capability] ?? false;
}

/** The modes `vendor`'s **enabled** session drivers execute in, in driver order. */
export function providerModes(vendor: Vendor): readonly string[] {
  return PROVIDERS[vendor].drivers
    .filter((driver) => driver.kind === "session" && driver.enabled && driver.mode !== undefined)
    .map((driver) => driver.mode as string);
}
