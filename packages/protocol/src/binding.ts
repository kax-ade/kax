import { z } from "zod";
import { ConversationId, DisplayName, UserId, Vendor } from "./primitives.js";
import { type OpenEnum, openEnum } from "./open-enum.js";
import { PROVIDERS, PROVIDER_IDS, ProviderDescriptor, providerModes } from "./providers.js";


/**
 * How a conversation is being executed (design §3).
 *
 * - `sdk` — the vendor's Agent SDK as a subprocess. Token-granular events, `canUseTool` approval
 *           interception, in-place model switching. The default.
 * - `pty` — the real vendor CLI under a daemon-owned PTY (P2). Turn-granular events.
 * - `acp` — an Agent Client Protocol subprocess (§6). Not implemented.
 *
 * **There is no `mirror` mode, and the omission is the point.** It used to name "a human's own CLI,
 * tailed read-only", described in its own doc as "a staging state, never a destination" — which is a
 * mode admitting it is not one. A mode says *how a binding of ours executes this conversation*, and
 * the mirror case is precisely the one where no binding of ours executes it at all. That question
 * belongs to `SessionState`, so it went there: a session that is `dead` or `occupied` has **no
 * binding and therefore no mode**, and its `mode` is absent.
 *
 * **Which makes `mode: undefined` answer two questions, so read it against the state.** `state`
 * says whether anything of ours is executing the conversation; `mode` says how, and is meaningful
 * **only while `state === "alive"`**. Read it there and `undefined` has exactly one meaning left —
 * a daemon that predates the conversation/binding split and does not report modes. Read outside
 * `alive`, it means nothing at all and a client must not infer from it.
 */
export const SessionMode = z.enum(["sdk", "pty", "acp"]);
export type SessionMode = z.infer<typeof SessionMode>;

/**
 * **How much of CADRE's own approval gate a person has switched off.**
 *
 * CADRE does not hand tool permissions to the vendor. A session is started with the gate on
 * (the deleted Rust driver's `ClaudeOptions::gate_tools`, #1182; the Node host passes no
 * permission mode of its own and every request still becomes a `permission_request` event), and a
 * human answers it — which is what makes a decision auditable and what lets somebody
 * on another machine answer it. That is the default and it is `ask`.
 *
 * - `ask` — every request goes to a person. The default, and the only value a daemon that predates
 *   this field can be in.
 * - `bypass` — the gate answers `allow` itself. No prompt, no wait, and **no human in the record**;
 *   see below on why that is said out loud rather than merely implemented.
 * - `plan` — the *vendor's* plan mode, which is a different kind of thing from the two above and is
 *   the reason this is one enum rather than a boolean. Planning is model behaviour: the agent is
 *   told to produce a plan instead of acting, so no gate can imitate it and only a vendor that has
 *   the mode can offer it ({@link permissionModeSupported}). The gate stays *on* underneath —
 *   `plan` is not permission to do anything.
 *
 * # Two values that are deliberately absent, and what they are waiting for
 *
 * `read` and `write` — "approve reads automatically", "and edits inside this folder" — are the two
 * people ask for most, and they need something this repo does not yet have: a **measured** list of
 * which tools each vendor's gate actually sees. `can_use_tool` fires only for calls the CLI decides
 * need permission (`crates/cadre-adapter/src/claude/adapter.rs`, and
 * `docs/superpowers/specs/2026-08-17-permission-translation-matrix.md` §3 on the scheduler tools it
 * never fires for), so a table built from the tool names a transcript happens to show would be a
 * guess in both directions: it could auto-approve a mutation, or it could describe a mode that does
 * nothing at all because reads never asked. Codex is worse — its five approval methods are known
 * (`item/{commandExecution,fileChange,permissions}/requestApproval`, `execCommandApproval`,
 * `applyPatchApproval`) but the params of a file change are not recorded anywhere here, so which
 * files a patch touches cannot be answered, and "edits inside this folder" cannot be enforced.
 *
 * So they are not here. This enum takes them additively when the measurement exists.
 *
 * # An {@link openEnum}, and the fail-closed rule that goes with it
 *
 * Open rather than closed for the usual reason — a value added later must not make an older peer's
 * parse of a whole frame fail — but the choice against `catch` is specific to this field and is a
 * security argument rather than a compatibility one.
 *
 * `catch("ask")` would degrade an unknown mode to the default, and *that is the dangerous
 * direction*: a newer daemon reporting a mode an older client has never heard of would have the
 * client draw "every request goes to a person" over a session where that is false. Preserving the
 * string lets the client say "a mode this build does not know" instead, which is honest.
 *
 * The other half of the rule belongs to whoever *acts* on the value: **an unrecognised mode is
 * `ask`**. Preserve it for display, never for permission. `permissionModeGrantsAll` is that rule
 * written once so no reader has to remember it.
 */
export const PERMISSION_MODES = ["ask", "bypass", "plan"] as const;
export const PermissionMode = openEnum(PERMISSION_MODES);
export type PermissionMode = OpenEnum<(typeof PERMISSION_MODES)[number]>;

/** The value every session is in unless somebody changed it, and what absence means. */
export const DEFAULT_PERMISSION_MODE: PermissionMode = "ask";

/**
 * Does this mode mean "do not ask anybody"?
 *
 * The **only** function that may answer that question, and it answers `false` for everything it
 * does not recognise. A reader that compared `mode !== "ask"` instead would read a future
 * `"read"` — or a typo, or a hostile string — as blanket permission, which is the one mistake this
 * field can make that nobody would see until after the tool ran.
 */
export function permissionModeGrantsAll(mode: PermissionMode | undefined): boolean {
  return mode === "bypass";
}

/**
 * Can `vendor` be put in `mode` at all?
 *
 * Per vendor because `plan` is the vendor's own: Claude has `--permission-mode plan` and Codex has
 * nothing equivalent, so offering it there would draw a control that could only ever be refused.
 * `ask` and `bypass` are CADRE's own gate and therefore true everywhere, including for a vendor
 * added later — which is why the default answer for an unknown mode is *false* but for these two is
 * *true*: a mode this build does not know is one this build cannot honour.
 *
 * A client uses this to disable a row with the reason on it rather than to hide it, the way
 * `DraftControls` already treats a provider a machine cannot run. See
 * {@link permissionModeRefusal} for the sentence.
 */
export function permissionModeSupported(vendor: Vendor, mode: PermissionMode): boolean {
  if (mode === "ask" || mode === "bypass") return true;
  if (mode === "plan") return PROVIDERS[vendor].capabilities.planMode;
  return false;
}

/** Why {@link permissionModeSupported} said no, as a key a catalog translates. */
export function permissionModeRefusal(
  vendor: Vendor,
  mode: PermissionMode,
): "plan.unsupported" | "mode.unknown" | undefined {
  if (permissionModeSupported(vendor, mode)) return undefined;
  return mode === "plan" ? "plan.unsupported" : "mode.unknown";
}

/**
 * One `(vendor, mode)` pair a machine can actually execute — what an adapter *is*, on the wire.
 *
 * **Why this exists beside `capabilities: Vendor[]` rather than replacing it.** A vendor list answers
 * "can this machine run claude?" and nothing else, and the question a spawn surface has to answer is
 * "can this machine run claude *in a terminal*?". Those are different on two axes and both are real:
 *
 * - by design — `pty` exists for `claude` only (§5.3: a wrapper needs the native session id before
 *   the first byte, and Codex has no equivalent for an interactive TUI), so a client could in
 *   principle hard-code it;
 * - **per machine** — a daemon whose `node-pty` failed to load registers no PTY adapter at all
 *   (`cli/src/host.ts` probes and warns), and that daemon is indistinguishable from a healthy one in
 *   a `Vendor[]`. No constant can cover it, so before this field the answer arrived as a daemon
 *   refusal *after* the user had already chosen the mode.
 *
 * **Additive on purpose, in both directions.** It is a second, optional field rather than a widening
 * of `capabilities`, because both ends of the wire move independently:
 *
 * - an older daemon sends `capabilities` and no `adapters`, so **absent means "not advertised",
 *   never "none"** — a client must fall back to whatever it assumed before, not conclude the machine
 *   can execute nothing;
 * - an older client parses the richer message with `capabilities` unchanged and drops the field it
 *   does not know (zod strips unknown keys), so nothing it renders changes.
 *
 * Present-and-empty is a real statement, and distinct from absent: a daemon that advertises adapters
 * and lists none has no adapters.
 */
export const MachineCapability = z.object({
  vendor: Vendor,
  mode: SessionMode,
});
export type MachineCapability = z.infer<typeof MachineCapability>;

/**
 * The `(vendor, mode)` advertisement field, spelled once and shared by the three messages that carry
 * it: `daemon.info.result` (local), `uplink.hello` (daemon -> relay) and `MachineInfo` (relay -> client).
 * Optional in all three for the compatibility reason above.
 */
export const MachineCapabilitiesField = z.array(MachineCapability).optional();

/**
 * Where a model id in {@link MachineModel} came from.
 *
 * - `vendor` — the agent itself listed it. Claude's `initialize` reply carries a `models[]` array,
 *   and codex answers `model/list`.
 * - `custom` — a human wrote it into the `models` section of `~/.cadre/config.json`. Never
 *   validated against the vendor, because nothing on this side can validate it (see below).
 */
export const ModelSource = z.enum(["vendor", "custom"]);
export type ModelSource = z.infer<typeof ModelSource>;

/**
 * **Which of the vendor's two sides listed a `vendor`-sourced model.** A refresh asks both, and they
 * answer different questions:
 *
 * - `cli` — the agent's own command line, in its handshake: Claude's `initialize` `models[]`, codex's
 *   `model/list`. Aliases (`sonnet`), the `default` sentinel, the `[1m]` variants and display names.
 * - `endpoint` — the provider endpoint the machine's active profile points at, asked over HTTP
 *   (`GET /v1/models`) during the same refresh. The complete ids that endpoint will actually serve.
 *
 * A field beside {@link ModelSource} rather than a third value of it: `source` is a closed enum the
 * relay validates member by member, so a new value there would make a newer daemon's whole hello
 * unparseable to an older relay. This is **optional and open** instead — absent means the daemon did
 * not say (an older one, the built-in floor, a custom id), and a value this build does not know is
 * carried through rather than refused.
 */
export const MODEL_ORIGINS = ["cli", "endpoint"] as const;
export const ModelOrigin = openEnum(MODEL_ORIGINS);
export type ModelOrigin = OpenEnum<(typeof MODEL_ORIGINS)[number]>;

/**
 * One model a machine can start a vendor with.
 *
 * **This is data, not a capability gate, and the difference is why it is allowed to exist at all.**
 * `crates/cadre-adapter/src/contract.rs` argues against advertisements that can disagree with the
 * running process — it is the reason `set_model` is deliberately *not* a `SessionCapability` — and a
 * reviewer meeting this field will reach for that rule. It does not bind here. That rule governs
 * **capability gates**, where a boolean claims a method will work and the method then does something
 * else; the failure is silent and structural. A model list is a menu: a stale entry produces a
 * vendor-side error the moment a turn runs, which is exactly what typing an unknown id does today
 * (measured on claude 2.1.218 in `crates/cadre-claude-sdk/src/session.rs`, deleted in #1182 —
 * `set_model` accepts `no-such-model-xyz` and answers `{"subtype":"success"}`, and only the turn
 * fails). So the worst a stale entry costs is the error the user would have got anyway, and the
 * alternative — a hardcoded client table — goes stale between vendor releases with no way for a
 * machine to correct it.
 *
 * `id` is what travels as `SpawnArgs.model`, so the two must be the same string. `label` is what a
 * picker shows; a custom id has no vendor label, and the daemon fills it with the id rather than
 * leaving a picker with a blank row.
 */
/**
 * One reasoning-effort level, as the vendor spells it: `low`, `high`, `xhigh`, `max`, …
 *
 * A bounded word rather than an enum: both vendors add levels between releases (claude added `xhigh`
 * and `max`, codex `minimal` and `xhigh`), and the level is passed through to the vendor untouched,
 * so a list this file pinned would only go stale.
 */
export const ModelEffort = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
export type ModelEffort = z.infer<typeof ModelEffort>;

export const MachineModel = z.object({
  vendor: Vendor,
  /** Exactly what a spawn sends as its `model`. */
  id: z.string().min(1),
  /** The vendor's own display name, or the id for a custom entry. */
  label: z.string().min(1),
  /** The vendor's one-line description, where it offers one. */
  description: z.string().optional(),
  source: ModelSource,
  /** Which side of the vendor listed it, for a `vendor` entry. See {@link ModelOrigin}. */
  origin: ModelOrigin.optional(),
  /**
   * The reasoning-effort levels the vendor says this model accepts, in its own order and spelling
   * (claude's `supportedEffortLevels`, codex's `supportedReasoningEfforts`). Absent is "not reported"
   * — a picker falls back to the vendor's usual levels; empty is "this model takes no effort".
   */
  efforts: z.array(ModelEffort).max(16).optional(),
  /** The level the vendor uses when none is chosen (codex's `defaultReasoningEffort`), where it says. */
  defaultEffort: ModelEffort.optional(),
  /**
   * The complete model this id runs today, as the vendor's own CLI resolved it (claude's
   * `resolvedModel`: `opus[1m]` → `claude-opus-5-5[1m]`). What a picker groups an alias by, rather
   * than a table that goes stale with every release. Absent where the vendor does not say, and for
   * `default`, whose target is a setting rather than a model.
   */
  resolvedModel: z.string().min(1).max(256).optional(),
});
export type MachineModel = z.infer<typeof MachineModel>;

/**
 * **One model a person added by hand, as a write** — an id and, optionally, what to call it.
 *
 * The write counterpart of the `custom`-sourced {@link MachineModel}, and the reason the name is
 * here at all: a harvested model arrives with a `label` a picker shows, and a hand-added id had
 * none, so the daemon filled `label` with the id and `claude-fable-5-1` rendered as a bare slug
 * beside "Sonnet 5".
 *
 * `name` is optional because an id is a perfectly good thing to call a model, and requiring one
 * would make an add form refuse a paste. It is stored beside the id in `~/.cadre/config.json` and
 * read back as {@link MachineModel.label}, so one rendering path serves both kinds of row.
 *
 * See {@link MachineModelsWriteCmd.models} for how this reaches the daemon and why it did not
 * simply widen `ids`.
 */
export const CustomModelInput = z.object({
  /** Exactly what a spawn sends as its `model`. */
  id: z.string().min(1),
  /** What a picker shows. Absent means the id is the label. */
  name: z.string().min(1).optional(),
});
export type CustomModelInput = z.infer<typeof CustomModelInput>;

/**
 * The model advertisement field, spelled once and shared by the three messages that carry it:
 * `daemon.info.result` (local), `uplink.hello` (daemon -> relay) and `MachineInfo` (relay -> client).
 *
 * **Absent means "unknown", never "none"** — the same contract {@link MachineCapabilitiesField}
 * documents. A client that read silence as "this machine can run no model" would refuse every spawn
 * on a freshly started daemon, so both send sites omit the field rather than send `[]`, and a reader
 * that finds it absent offers its own fallback (the vendor's own `default` id) instead of an empty
 * menu.
 *
 * **What that silence means has narrowed, and the narrowing is the point.** It used to be the state
 * of *every* freshly started daemon: the list is harvested from a real session's handshake rather
 * than probed for, so a machine that had never launched claude had nothing at all to say, and the
 * first thing a local-only user met was a picker holding one guessed id. Since {@link BUILTIN_MODELS}
 * the daemon merges a floor for every vendor it can *launch*, so a current daemon sends a list
 * whenever `capabilities` is non-empty. Absent now means one of two things — an older daemon, or a
 * machine that can launch nothing — and the fallback still covers both.
 *
 * **It does not mean the harvest succeeded.** The floor is indistinguishable from a harvest in this
 * field by design (see {@link builtinModels} on why `source` stays `"vendor"`); the question of
 * whether anything was actually read from the vendor is {@link MachineModelHarvestField}'s.
 *
 * Present-and-empty is a real statement and distinct from absent, exactly as for capabilities.
 */
export const MachineModelsField = z.array(MachineModel).optional();

/**
 * The row every vendor's floor leads with, and **it is CADRE's sentinel rather than a model id**.
 *
 * A draft whose model is `default` sends **no `model` at all** — `draftSpawn.ts` drops the key — so
 * this row means *"let the agent use whatever it is configured for"*: `~/.codex/config.toml`,
 * Gemini's own default, claude's own first `initialize` entry. That is the most common spawn there
 * is, and it is the one thing a hardcoded table must not take away.
 *
 * **Every vendor gets it, and the reasoning that said otherwise was wrong.** The first draft of this
 * table gave the row to claude alone, on the ground that claude's `initialize` reply really does
 * list `value: "default"` while codex marks an entry `isDefault` instead — so for codex the row
 * looked like a guess worth replacing with real ids. That reads `default` as a vendor string, and it
 * is not one: it never reaches a vendor. Omitting it for codex removed the ability to spawn without
 * pinning a model, which the e2e suite caught by failing to find the option it had always picked.
 *
 * It is first for a second reason too: it is spawnable whatever else in the table has been retired,
 * so the floor is never *worse* than the single-entry fallback it supersedes.
 */
const DEFAULT_BUILTIN_MODEL: BuiltinModel = {
  id: "default",
  label: "Default",
  description: "Let the agent use whatever model it is configured for.",
};

/** One row of {@link BUILTIN_MODELS}: everything but the vendor, which the table's key supplies. */
export interface BuiltinModel {
  /**
   * What a picker puts in the draft's `model` — which is *usually*, but not always, what the spawn
   * sends. {@link DEFAULT_BUILTIN_MODEL}'s `"default"` is the exception and the reason this is not
   * worded as "exactly what a spawn sends": the client drops the `model` key entirely for that one.
   */
  id: string;
  /** What a picker shows. */
  label: string;
  /** Optional one-liner, for the rows where it earns its place. */
  description?: string;
}

/**
 * The models CADRE offers when nothing has been harvested — a **floor, not a catalogue**.
 *
 * # Why the list is local, and not served
 *
 * **CADRE runs with no relay at all**, and local-only is a first-class mode rather than a
 * degraded one (DESIGN.md §1). A server-sourced model list would therefore leave exactly the
 * users who never sign in with an empty picker, and a desktop app that cannot name a model
 * offline is broken in its simplest configuration. So the table ships in the binary.
 *
 * It lives in `@cadre/protocol` rather than in the client because the *daemon* is what merges
 * it into an advertisement (`crates/cadred/src/daemon.rs`) and the CLI reads the same
 * advertisement. Three drifting copies of a stale list is worse than one.
 *
 * # Why it is a floor and not a replacement
 *
 * The harvest is still the authority, and **a successful one retires this table for that vendor
 * entirely** — not merely the ids it happens to repeat. `crates/cadred/src/models.rs`
 * (`merge_builtin_floor`) skips any vendor whose last harvest outcome is `ok`, because a vendor that
 * has spoken has said what its list *is*, omissions included. Suppressing only exact-id collisions
 * was the first version of this and an independent review was right to call it a defect: it left
 * every builtin id the vendor had retired standing for as long as CADRE shipped the table, which is
 * a second unaccountable catalogue rather than a floor.
 *
 * Below `ok`, the order is harvest, then the user's own `config.json` ids, then this — so a floor
 * entry only ever fills a gap nobody else claimed. That is what makes fixing the harvest an additive
 * change rather than a rewrite.
 *
 * # How a stale entry degrades
 *
 * To **a wrong-but-overridable default, never to a crash or an empty picker**, and that is the
 * only property this table has to keep. A retired id is one row in a menu whose selection
 * produces the vendor-side error the user would have got by typing it — measured on claude
 * 2.1.218, `set_model("no-such-model-xyz")` answers `{"subtype":"success"}` and only the turn
 * fails (`crates/cadre-claude-sdk/src/session.rs`, deleted in #1182). The three escapes are all
 * already built: one session of that vendor replaces the row with the harvested truth, the
 * `models` section of `~/.cadre/config.json` adds any id this table has never heard of, and
 * claude's `default` row below is spawnable whatever else has been retired.
 *
 * # This table needs a review cadence, and that is a real cost
 *
 * Not a hypothetical one: **two of the eleven ids first written here were already dying**, and both
 * were caught by review rather than by anything automatic. `gpt-5.4` leaves Codex for
 * ChatGPT-signed-in users on 2026-08-31 — six days after it was added — and `gemini-3-pro` named a
 * model shut down on 2026-03-09 under a spelling (`gemini-3-pro-preview`) it never had. A retiring
 * id in the *floor* inverts the feature: this list is what is supposed to work when the harvest
 * cannot, so a user who picks a dead row was failed by the fallback itself.
 *
 * Nothing in this repo can detect that. The ids are opaque strings to every test here; the byte
 * fences prove the three copies agree, not that any of them is true. **So this table has to be read
 * against the vendors' own model lists on a cadence** — at minimum whenever a vendor ships a
 * generation, which in 2026 has been roughly quarterly. The reference implementation this seed came
 * from shows exactly that churn in its changelog, and the honest position is that CADRE has
 * inherited it rather than avoided it.
 *
 * # What is in it, and how sure
 *
 * Confidence is uneven and is recorded rather than smoothed over:
 *
 * - **claude** — corroborated twice (the reference implementation and the model catalogue bundled
 *   with this repo's tooling). Bare aliases rather than dated suffixes, which is what the vendor
 *   accepts.
 * - **codex** — `gpt-5.6-sol`, `gpt-5.6-terra` and `gpt-5.6-luna` are the flagship/workhorse/budget
 *   tiers of the GPT-5.6 family (GA 2026-07-09), all three confirmed. `gpt-5.5` (2026-04-23) is
 *   confirmed, superseded, still selectable, and on no announced retirement list.
 * - **gemini** — verified verbatim against Google's published model list, which matters more here
 *   than anywhere else in this table: **CADRE cannot harvest gemini at all**, so these rows are not
 *   a floor under a harvest but the only list there will ever be until the SDK regains the field.
 *   `agent-client-protocol` 2.0.0 dropped `availableModels`, so serde discards gemini's list before
 *   `crates/cadre-acp` can read one entry (`ModelsSection`'s `NEVER_HARVESTED` set exists for that
 *   reason). A wrong id here is permanently wrong.
 */
export const BUILTIN_MODELS: Record<Vendor, readonly BuiltinModel[]> = {
  claude: [
    DEFAULT_BUILTIN_MODEL,
    { id: "claude-opus-5-5", label: "Opus 5.5" },
    { id: "claude-sonnet-5", label: "Sonnet 5" },
    { id: "claude-fable-5-1", label: "Fable 5.1" },
    { id: "claude-sonnet-4-6", label: "Sonnet 4.6" },
    { id: "claude-haiku-4-5", label: "Haiku 4.5" },
  ],
  codex: [
    DEFAULT_BUILTIN_MODEL,
    { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
    { id: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
    { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
    // A generation behind and kept deliberately: superseded by 5.6 but still selectable in Codex,
    // and not on any announced retirement list. `gpt-5.4` was here and is **gone** — it leaves
    // Codex for ChatGPT-signed-in users on 2026-08-31, and OpenAI's own migration points at
    // `gpt-5.6-terra`, which is already above. See the retirement note in the module docs.
    { id: "gpt-5.5", label: "GPT-5.5" },
  ],
  gemini: [
    DEFAULT_BUILTIN_MODEL,
    // **Verified verbatim against Google's own model list, because nothing else can verify them.**
    // `gemini-3-pro` was here and was wrong twice over: the id Google published was
    // `gemini-3-pro-preview` (so the spelling never existed) and that model was **shut down on
    // 2026-03-09**. On a vendor whose list can never be harvested, that row would have been
    // permanently wrong rather than wrong until the next session.
    //
    // One stable id and one preview id, on purpose: `-preview` entries are deprecated with as
    // little as two weeks' notice, so a gemini floor made only of them has a short and unattended
    // half-life.
    { id: "gemini-3.7-flash", label: "Gemini 3.7 Flash" },
    { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro (preview)" },
  ],
};

/**
 * One vendor's floor as advertisable models.
 *
 * **`source` is `"vendor"` and not a third variant**, which is the one judgement call in this
 * feature and is made in the compatibility direction. {@link ModelSource} is a closed `z.enum` on
 * both sides of a wire that three messages carry (`daemon.info.result`, `uplink.hello`,
 * `MachineInfo`) and that the Go relay decodes field by field. A `"builtin"` variant would make a
 * newer daemon's advertisement unparseable to an older client — and because `models` is nested
 * inside `daemon.info.result`, the casualty is the *whole message*, so the client concludes the
 * daemon is broken. That is a strictly worse user-visible failure than the one being fixed.
 *
 * Overloading `"vendor"` is honest on its own terms: `source` answers *who chose this id* — the
 * vendor's own catalogue versus a human's `config.json` — and a builtin entry is a vendor id.
 * What differs is *how CADRE learned it*, which is a different axis and is exactly what
 * {@link MachineModelHarvest} carries. So the distinction a settings surface needs is on the wire
 * without an open-enum change.
 *
 * A fresh array each call: this is copied into an advertisement the caller then merges into.
 */
export function builtinModels(vendor: Vendor): MachineModel[] {
  return BUILTIN_MODELS[vendor].map((model) => ({
    vendor,
    id: model.id,
    label: model.label,
    ...(model.description === undefined ? {} : { description: model.description }),
    source: "vendor" as const,
  }));
}

/**
 * What became of a machine's **last** attempt to harvest one vendor's model list.
 *
 * The distinction this exists to make: **"the harvest ran and failed" is not "the harvest has not
 * run yet"**, and before this the two were indistinguishable. The harvest is fire-and-forget by
 * design (§5.1 forbids a probe on any critical path), and it swallowed its failures in three
 * places — `ModelCatalog::record` returned early on an empty list, the codex side turned a
 * timeout into `Vec::new()` via `unwrap_or_default`, and the claude side did nothing at all when
 * `initialize` did not answer in time. A client therefore rendered "Nothing harvested yet…"
 * forever, which is a lie whenever a harvest really ran and really failed.
 *
 * Deliberately **not** a fix by making the harvest eager or fatal. It stays exactly as lazy and
 * exactly as non-fatal; what changes is that it now *says* what happened.
 *
 * An {@link openEnum} rather than a `z.enum`, for the reason {@link MODE_REFUSAL_REASONS} is one:
 * a sixth outcome must not make an older peer's parse fail. A reader that does not know a value
 * should treat it as "attempted, outcome unrecognised" — which is still strictly more than it
 * knew before, because the *attempt* is what absence versus presence carries.
 */
export const MODEL_HARVEST_OUTCOMES = [
  /** The vendor answered and its list was recorded. The list may still be short. */
  "ok",
  /**
   * The vendor answered and named no model. Distinct from `ok` because it is the one outcome
   * where the daemon deliberately keeps an *older* list standing: `ModelCatalog::record` refuses
   * to replace a good list with nothing, since a slow handshake and a genuinely empty vendor look
   * identical from there.
   */
  "empty",
  /** No answer inside the harvest budget. The commonest real failure, and previously silent. */
  "timed-out",
  /** The vendor answered an error, or a paginated answer ran out before it completed. */
  "vendor-error",
  /**
   * **This build cannot read this vendor's list at all** — a property of CADRE, not of the
   * machine. Gemini: `agent-client-protocol` 2.0.0's `NewSessionResponse` has no field for the
   * `availableModels` the agent really sends, so serde discards them. "Nothing harvested yet"
   * would promise a list that never arrives, and send the reader off to start a session instead
   * of adding a custom id. Naming it on the wire also retires the client-side hardcoded
   * `NEVER_HARVESTED` set, which is the same fact kept in a second place.
   */
  "unsupported",
] as const;
export const ModelHarvestOutcome = openEnum(MODEL_HARVEST_OUTCOMES);
export type ModelHarvestOutcome = OpenEnum<(typeof MODEL_HARVEST_OUTCOMES)[number]>;

/** One vendor's last harvest attempt on one machine. See {@link MODEL_HARVEST_OUTCOMES}. */
export const MachineModelHarvest = z.object({
  vendor: Vendor,
  outcome: ModelHarvestOutcome,
  /**
   * Why, for a person — and **optional on every outcome, including the failures**.
   *
   * A reader must therefore **branch on `outcome`** and treat this as decoration, never the reverse.
   * The daemon omits it on `ok`, and it can be absent on a failure too: the message is dropped when
   * it is empty or not fit for the wire (`cadre_adapter::models::ModelCatalog::record_outcome`
   * applies the same bound to it that ids and labels get, because it comes from a vendor reply CADRE
   * may have misread). A UI with no sentence to show still has an outcome to name, which is the part
   * that carries the meaning.
   */
  detail: z.string().optional(),
});
export type MachineModelHarvest = z.infer<typeof MachineModelHarvest>;

/**
 * The harvest-state field, spelled once so the messages that adopt it cannot invent two shapes.
 *
 * **Two levels of absence, and they mean different things.** The field absent means *this daemon
 * does not report harvest state* — the same "not advertised, never none" contract
 * {@link MachineModelsField} documents. A vendor absent from a *present* array means **no harvest
 * of that vendor has been attempted here**, which is the state the old code could not distinguish
 * from failure. A vendor present with a non-`ok` outcome is the failure.
 *
 * Carried on `machine.models.result` (`events.ts`) and nowhere else *yet*, which is a scoping
 * decision rather than an oversight. That is the message the machine-settings surface reads, and
 * it works identically for a local daemon and for one reached over a relay — so the distinction
 * lands exactly where the lie is currently told, with no asymmetry between local and remote. The
 * three advertisement messages carry the *menu*, consumed by a composer that has no use for why a
 * menu is short; putting it there also means teaching the Go relay to decode and re-emit it
 * (`services/api/internal/relay/uplink.go` decodes `models` field by field), which is a
 * three-language change for a surface with no consumer. This field exists so that change is an
 * adoption rather than a redesign.
 */
export const MachineModelHarvestField = z.array(MachineModelHarvest).optional();

/**
 * One vendor's **custom model list as it currently stands on disk**, as an opaque token.
 *
 * The compare-and-swap half of {@link MachineModelsWriteCmd}: a client reads this beside the list,
 * sends it back with the replace it computed from that list, and the daemon refuses the write if the
 * stored list is no longer the one the token describes. That is what stops the second of two people
 * editing one machine from silently dropping the first one's addition (#370).
 *
 * **Opaque, and deliberately not the list itself.** Three properties fall out of that:
 *
 * - it is derived from the **file**, so a hand edit moves it exactly as a CADRE write does — the
 *   command has never been allowed to assume it wrote what it last read, and this keeps that true;
 * - it is **not** derived from the advertised list, so a vendor harvest landing between a read and a
 *   write cannot move it. A custom id the vendor also reports is dropped from the advertisement but
 *   stays in the file, and a token that moved with the advertisement would refuse writes nobody
 *   raced;
 * - a client cannot compute one, which is the point: it can only echo what it was told, so there is
 *   no second implementation of the rule to drift.
 */
export const MachineModelVersion = z.object({
  vendor: Vendor,
  /** Compared for equality and never parsed. Its derivation is the daemon's business. */
  version: z.string().min(1),
});
export type MachineModelVersion = z.infer<typeof MachineModelVersion>;

/**
 * The per-vendor version tokens, spelled once so the two result messages cannot invent two shapes.
 *
 * **Optional, and absent means "this daemon does not offer the check"** — an older build, which a
 * newer client must keep working against. A client with no token sends none, and a daemon that
 * receives none writes unconditionally, which is precisely the behaviour that shipped before this
 * field existed. So neither side is broken by the other being older; what an older peer loses is the
 * refusal, not the write.
 *
 * One entry per vendor rather than one token for the file, so two people configuring *different*
 * vendors on one machine do not refuse each other for a race neither of them ran.
 */
export const MachineModelVersionsField = z.array(MachineModelVersion).optional();

/**
 * **The model one machine starts one vendor with when a spawn names none** — the machine default.
 *
 * # What it is, and where it acts
 *
 * A spawn whose picker sits on `default` sends **no `model` key at all** (see
 * {@link DEFAULT_BUILTIN_MODEL}, and `draftSpawn.ts`, which drops it). That has always meant *"let
 * the agent use whatever it is configured for"*, and this field is the machine saying what it is
 * configured for. The substitution therefore happens **on the machine**, in
 * `cadred::adapters::BridgedAdapter::start` — the same layer that already injects the active
 * provider profile's environment, and for the same reason: it is a property of the box rather than
 * of the request, so it must apply to every spawn that reaches that box, whether it came from the
 * desktop app, from `cadre run` on the machine itself, or from another human over a relay.
 *
 * Three consequences, each deliberate:
 *
 * - **Nothing on the wire changes.** `default` is still dropped rather than sent as a literal, and
 *   is still never suffixed with `[1m]`. A client that pins a model explicitly is untouched: the
 *   substitution only fills an *absent* `model`.
 * - **The `default` row says so.** With a default configured, the vendor's own description of that
 *   row ("Use the default model (currently …)") would be actively false, so the daemon replaces it
 *   with its own — see `cadred::models::ModelsStore::describe_default`. That is machine-reported
 *   data on `MachineModel.description`, exactly like a vendor label, which is why it is not
 *   translated.
 * - **It is not a validity claim.** No id is validated anywhere — `set_model` accepts
 *   `no-such-model-xyz` and only the turn fails, and whether an id works is a property of the
 *   *endpoint* rather than of the machine. So this says what the machine will ask for, never that
 *   asking will work.
 *
 * # Why `default` is never stored here
 *
 * `default` is CADRE's sentinel rather than a model id, so a stored `"default"` would be a
 * substitution that substitutes the sentinel. `cadred::paths::set_custom_models` normalises it to
 * *no default at all*, which is the same statement and the one that leaves `config.json` free of a
 * value nothing can act on.
 */
export const MachineModelDefault = z.object({
  vendor: Vendor,
  /**
   * Exactly what the machine will send the vendor. An **advertised** id, in the sense
   * {@link MachineModel.id} is one — never an alias this client resolved, and never a `[1m]` form
   * something appended.
   */
  modelId: z.string().min(1),
});
export type MachineModelDefault = z.infer<typeof MachineModelDefault>;

/**
 * The machine-default field, spelled once so the two result messages cannot invent two shapes.
 *
 * **Two levels of absence, and they mean different things** — the pattern
 * {@link MachineModelHarvestField} documents. The field absent means *this daemon is older than the
 * setting*; a vendor absent from a present array means *that vendor has no default here*, which is
 * the ordinary state of every machine nobody has configured.
 *
 * Carried on `machine.models.result` and `machine.providers.result` and **not** on the three
 * advertisement messages, which is the same scoping decision `MachineModelHarvestField` records:
 * those carry the *menu*, the Go relay decodes them field by field
 * (`services/api/internal/relay/uplink.go`), and a composer has no use for the value because the
 * machine is what applies it. What the composer needs is the sentence on the `default` row, which
 * rides on `description` — a field the relay already forwards.
 */
export const MachineModelDefaultsField = z.array(MachineModelDefault).optional();

/**
 * How one machine authenticates one vendor — the "how to auth" half of a provider.
 *
 * **A list rather than a toggle, because Claude's really is three-valued.** The reference
 * implementation this surface is modelled on pins two special entries above every user-created
 * one ("use local settings" and "CLI login") and treats them as first-class choices rather than as
 * the absence of a choice. Codex and Gemini use the first and the last of these and never the
 * middle, which is a client-side restriction rather than a wire one: a mode a vendor has no use
 * for is not worth a second enum.
 *
 * An {@link openEnum} for the reason {@link MODEL_HARVEST_OUTCOMES} is one — a fourth mode must
 * not make an older peer's parse of a whole result frame fail.
 */
export const PROVIDER_AUTH_MODES = [
  /**
   * Whatever the vendor's own CLI is logged into. Claude's OAuth session, Codex's ChatGPT sign-in.
   * The default, and the state of every machine nobody has configured.
   */
  "cli",
  /**
   * The settings file the vendor CLI already has on that machine — `~/.claude/settings.json`.
   *
   * **Selecting this never makes CADRE write that file**, and the distinction is the whole reason
   * the mode is named rather than implied: CADRE reads it to say what is there, and a session
   * started this way is one where the vendor resolves its own credentials from its own file.
   */
  "settings-file",
  /**
   * A profile CADRE owns: a base URL and a token kept in *CADRE's* `~/.cadre/config.json` and
   * handed to a session as environment. Nothing about it touches a vendor's files.
   */
  "profile",
] as const;
export const ProviderAuthMode = openEnum(PROVIDER_AUTH_MODES);
export type ProviderAuthMode = OpenEnum<(typeof PROVIDER_AUTH_MODES)[number]>;

/**
 * One CADRE-owned endpoint, **as it is read back** — and the missing field is the point.
 *
 * There is no `token` here, and the object is `.strip()`ped rather than passthrough, so a daemon
 * that ever put one in would have it removed by the client's own parse. A secret that is echoed is
 * a secret in every relay frame, every debug log and every serialized DOM snapshot; the only thing
 * a reader needs is {@link ProviderProfile.hasToken}, which answers the one question a settings
 * page asks ("is this profile complete?") and nothing else.
 *
 * Write it with {@link ProviderProfileInput}, which is the only shape that carries one.
 */
export const ProviderProfile = z.object({
  /** Stable across a rename, because `activeProfileId` points at it. */
  id: z.string().min(1),
  /** What a person calls it. */
  name: z.string().min(1),
  /** The endpoint this profile talks to, when it overrides the vendor's own. */
  baseUrl: z.string().optional(),
  /** Whether a token is stored for it. Never the token. */
  hasToken: z.boolean(),
  /**
   * Model ids this profile is known to serve.
   *
   * Per-profile rather than per-machine, and that is a measurement rather than a preference:
   * whether an id works is a property of the **endpoint**, not of the box. Measured on 2026-08-25
   * against a proxy `ANTHROPIC_BASE_URL`, `claude-fable-5` worked while `claude-opus-4-8` was
   * rejected as "may not exist or you may not have access" — and so was `sonnet`, which the
   * vendor's own menu had just offered. A machine-wide list cannot express that.
   */
  models: z.array(z.string().min(1)).default([]),
});
export type ProviderProfile = z.infer<typeof ProviderProfile>;

/**
 * The write shape of a profile, and the **only** place a token appears on the wire.
 *
 * `token` absent means *keep whatever is stored*, which is what lets a settings page send a whole
 * profile list back without having ever received the secrets in it. `token: ""` clears one — a
 * distinction absence cannot express, and the reason this is not simply `z.string().min(1)`.
 */
export const ProviderProfileInput = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  baseUrl: z.string().optional(),
  /** Absent: keep the stored token. `""`: remove it. Anything else: replace it. */
  token: z.string().optional(),
  models: z.array(z.string().min(1)).default([]),
});
export type ProviderProfileInput = z.infer<typeof ProviderProfileInput>;

/**
 * What the vendor's own installation already says — **read-only, and read-only on purpose**.
 *
 * CADRE reads `~/.claude.json` and `~/.codex/config.toml` to show a person which account or
 * endpoint their CLI is actually using, and **never writes either**. Two independent reasons, both
 * measured rather than assumed:
 *
 * - the reference implementation removed its own `settings.json` write because it destructively
 *   wiped user-configured keys with no recovery path;
 * - `crates/cadre-claude-sdk/src/options.rs` (deleted in #1182) passed an empty `--setting-sources`
 *   to keep `~/.claude/settings.json` out of sessions, because an ambient
 *   `"defaultMode": "bypassPermissions"` there silently ungated approvals. The Node host keeps that
 *   boundary as the SDK's `settingSources: []` (`packages/claude-host/src/session.mjs`).
 *
 * Deliberately shapeless — a list of key/value pairs rather than a per-vendor union. The keys are
 * vendor-specific (`oauthAccount.emailAddress`, `model_provider`, `base_url`) and a client maps the
 * ones it knows to a label and shows the rest verbatim, so a daemon can start reporting a new one
 * without a schema change and without an older client dropping the whole frame.
 *
 * **Never a secret.** The daemon reports an account name, a provider name and a base URL; an API
 * key in a vendor file is not copied here, because a read-only display of a credential is still a
 * credential on the wire.
 */
export const ProviderReference = z.object({
  /** The file this was read from, so a person can go and look. Absent when nothing was found. */
  path: z.string().optional(),
  entries: z.array(z.object({ key: z.string().min(1), value: z.string() })),
  /** Why there is nothing, when there is nothing: "no such file", "could not be parsed". */
  detail: z.string().optional(),
});
export type ProviderReference = z.infer<typeof ProviderReference>;

/**
 * What `settings-file` mode would actually hand a session on this machine — **and which files it
 * read to find out**.
 *
 * Two defects made this a wire field rather than a client-side guess.
 *
 * - The mode's own description named no file at all ("credentials CADRE reads out of the vendor's
 *   own settings file"), so a person was asked to trust a document they could not identify. Only
 *   the daemon knows where `$HOME` is, and for claude the file is **not** the one
 *   {@link ProviderReference} names: the reference is `~/.claude.json` (the OAuth login) and this
 *   mode reads `~/.claude/settings.json` (an `env` block). Naming one while reading the other is
 *   the exact confusion this field ends.
 * - {@link ProviderReference} was read as "what my sessions will use" while answering "what the
 *   vendor CLI holds on disk". Those coincide only under `cli`. With this field a client can show
 *   the credential the *selected* mode really supplies.
 *
 * **Never a secret, and derived rather than re-read.** `hasToken` and `baseUrl` are computed from
 * the very environment map the daemon would inject (`ProvidersStore::settings_file_env`), so the
 * panel cannot describe one thing while a session gets another — and the key's *value* has no field
 * here at all, for the reason {@link ProviderProfile} has none: a read-only rendering of a
 * credential is still a credential on a relay frame, in a log and in a DOM snapshot.
 *
 * `paths` is reported whether or not those files exist. A person choosing this mode needs to know
 * *where to look*, and "this is the file, and there is nothing in it yet" is a better answer than
 * silence — which is why emptiness is expressed by `baseUrl` and `hasToken` rather than by dropping
 * the paths.
 */
export const ProviderSettingsFile = z.object({
  /**
   * Every file this mode reads, absolute, in the order it reads them. One for claude
   * (`~/.claude/settings.json`); **two** for codex, because its endpoint and its key live apart —
   * `~/.codex/config.toml` names the provider and `~/.codex/auth.json` holds the key.
   */
  paths: z.array(z.string().min(1)).default([]),
  /** The endpoint those files name, redacted like every other endpoint. Absent when they name none. */
  baseUrl: z.string().optional(),
  /** Whether a credential would cross into the session. Never the credential. */
  hasToken: z.boolean(),
});
export type ProviderSettingsFile = z.infer<typeof ProviderSettingsFile>;

/**
 * **How a machine is told which program to launch for a vendor** — the Providers page's first
 * section, picked the way an auth mode is picked.
 *
 * - `auto` — search `PATH` for the vendor's command, **ignoring** `CADRE_*_PATH`, so the choice
 *   means what it says rather than silently deferring to a variable the person may not know is set.
 * - `path` — one absolute path the owner chose, stored in `~/.cadre/config.json` beside the Node
 *   path. Not `providers.json`: a path is not a secret, and that file's compare-and-swap guards
 *   credentials, which this must not be able to refuse or be refused by.
 * - `env` — the daemon's own `CADRE_CLAUDE_PATH` / `CADRE_CODEX_PATH` / `CADRE_GEMINI_PATH`, and
 *   *only* that: an unset variable is reported as nothing found rather than falling back to `PATH`.
 *
 * Nothing stored reports as `env` when that variable is set and `auto` otherwise, which is exactly
 * what the resolver did before the choice existed — so a machine nobody configured behaves as it
 * always has. Open, so a newer daemon's method reaches an older client as a word it can name.
 */
export const PROVIDER_EXECUTABLE_METHODS = ["auto", "path", "env"] as const;
export const ProviderExecutableMethod = openEnum(PROVIDER_EXECUTABLE_METHODS);
export type ProviderExecutableMethod = OpenEnum<(typeof PROVIDER_EXECUTABLE_METHODS)[number]>;

/**
 * **Whether the program the method found is one a session can be started with.**
 *
 * The acceptance rule is deliberately **one-sided: it never refuses a genuine CLI, and it may pass
 * something that is not one.** Every refusal is a condition a real vendor CLI cannot fail:
 *
 * - `missing` — the method found nothing: no such file, not executable, not absolute, the variable
 *   unset, or no command on `PATH`.
 * - `rejected` — the file is there but the OS will not run it as a program, or it ran and exited
 *   non-zero on its own account (not the shell's 126/127, which is a missing interpreter). Every
 *   Claude Code, Codex and Gemini CLI answers `--version` with success, so nothing genuine lands
 *   here.
 * - `checking` — found, and `--version` has not been read yet. Transient: the daemon is running it
 *   in the background and a re-read shortly will say more. **Accepted**, like everything below.
 * - `unverified` — found, but `--version` took too long, could not be run for a reason that says
 *   nothing about the program, or printed no version number. **Accepted**: a slow first run or a
 *   reworded banner is not evidence of a wrong program, and refusing on it would break the
 *   one-sided rule.
 * - `ok` — found, and `--version` printed a version.
 *
 * *Which* program it is — "is this really Claude Code?" — is reported as
 * {@link ProviderExecutable.warning} and never as a refusal. The product name in the banner and
 * the file name are good evidence when present and weak evidence when absent (Gemini prints a bare
 * version; a person may rename a binary or point at a wrapper), so they can raise a flag but must
 * not make the call.
 */
export const PROVIDER_EXECUTABLE_STATES = ["ok", "checking", "unverified", "rejected", "missing"] as const;
export const ProviderExecutableState = openEnum(PROVIDER_EXECUTABLE_STATES);
export type ProviderExecutableState = OpenEnum<(typeof PROVIDER_EXECUTABLE_STATES)[number]>;

/**
 * **Which program this machine would launch for a vendor, and which build of it.**
 *
 * # Why it is a wire field and not a client-side guess
 *
 * Because the client cannot know either half. The path is the resolver's answer — `CADRE_CLAUDE_PATH`
 * outranks a `PATH` walk, a version manager may put a shim in front, and on Windows the same name
 * resolves differently per `PATHEXT` entry — and the version is a `--version` call on that path.
 * Both live in the daemon, both were already measured there
 * (`cadre_adapter::availability::AvailabilityProbe` memoises the path;
 * `cadre_adapter::version::VersionProbe` memoises the version on the pair *(path, size+mtime)*), and
 * neither had any way to reach a reader.
 *
 * # Why a reader needs it
 *
 * It is the fact that turns "claude is broken" into "claude moved", which is the entire argument
 * `cadre_adapter::version`'s header makes. On this page specifically it answers two questions the
 * rest of it cannot: *which* of the several `claude` installations on this box is CADRE using, and
 * is the model list I am looking at from the build I just upgraded to. `claude` **updates itself in
 * place**, so the second question is asked far more often than it looks.
 *
 * # Absence, and the two kinds of it
 *
 * The whole object absent means **this daemon does not report it** — an older build, the same
 * contract {@link MachineProvider.settingsFile} keeps. A daemon that does report it sends the object
 * even when the vendor is not installed, with {@link ProviderExecutable.detail} carrying the
 * resolver's own sentence; "nothing is installed here, and here is what was looked for" is a strictly
 * better answer than silence, and it is the same reasoning `VendorUnavailable` is built on.
 *
 * **Never a credential.** A path and a version string are not secrets, and nothing else is carried.
 */
export const ProviderExecutable = z.object({
  /**
   * The program that would be launched — absolute where it was resolved, and otherwise the bare
   * name the OS is left to find (which is `codex`'s last resort and cannot be made absolute).
   *
   * Absent when the vendor could not be resolved at all, in which case {@link detail} says why.
   */
  path: z.string().min(1).optional(),
  /** The `major.minor.patch` read out of `--version`. Absent when none could be read. */
  version: z.string().optional(),
  /**
   * The `--version` line verbatim, which carries more than the number — `claude` names the product
   * in it. Absent when the probe could not run the binary.
   */
  raw: z.string().optional(),
  /**
   * Why there is no path or no version: the resolver's failure message, or the reason `--version`
   * could not be read. Absent when there is nothing to explain.
   */
  detail: z.string().optional(),
  /**
   * The method in effect — see {@link ProviderExecutableMethod}. Absent from a daemon older than the
   * choice, which only ever searched, so a client reads absence as `auto` with no way to change it.
   */
  method: ProviderExecutableMethod.optional(),
  /** The stored path for `path`, echoed whether or not it works so the field can be corrected. */
  configuredPath: z.string().optional(),
  /** The variable `env` reads — `CADRE_CLAUDE_PATH` and its siblings. Always sent by a new daemon. */
  envVar: z.string().optional(),
  /** That variable's value in the daemon's environment. Absent when it is unset. Not a secret. */
  envValue: z.string().optional(),
  /**
   * Whether a session can be started with what was found — see {@link ProviderExecutableState}.
   * Absent from an older daemon, in which case a client falls back to "found iff `path` is set".
   */
  state: ProviderExecutableState.optional(),
  /**
   * An **advisory** doubt about the program's identity: neither its `--version` banner nor its file
   * name names the vendor. Shown beside an accepted program, never a reason to refuse one.
   */
  warning: z.string().optional(),
  /**
   * What to send back as `expectedVersion` on {@link MachineProviderExecutableWriteCmd}. Not
   * `version`, which is the vendor's build number on this same object.
   */
  configVersion: z.string().optional(),
});
export type ProviderExecutable = z.infer<typeof ProviderExecutable>;

/**
 * Where a vendor's **verification** stands: has a real turn against the resolved route succeeded?
 *
 * `unprobed` is a member rather than an absent object, and that distinction is the whole
 * backward-compatibility story. A daemon that supports probing always reports one of these, so
 * *absent* means exactly one thing — this daemon is older than the feature and no verdict is ever
 * coming. A client may therefore disable a control on `unprobed` (a probe is being asked for right
 * now and will settle in seconds) while leaving it enabled on an absent object, instead of bricking
 * every machine running a daemon that predates the field.
 */
export const PROVIDER_PROBE_STATES = [
  /** Never asked, or the cached verdict was invalidated by an input change. */
  "unprobed",
  /** A turn is in flight. Never persisted: a daemon that dies mid-probe comes back `unprobed`. */
  "probing",
  /** A turn completed and the vendor answered. */
  "pass",
  /** The turn did not complete. {@link ProviderProbe.error} carries the vendor's own words. */
  "fail",
] as const;
export const ProviderProbeState = openEnum(PROVIDER_PROBE_STATES);
export type ProviderProbeState = OpenEnum<(typeof PROVIDER_PROBE_STATES)[number]>;

/**
 * **Whether this vendor can actually complete a turn on this machine**, proved by spending one.
 *
 * # Why nothing that already exists answers this
 *
 * Four things look like they do and none of them does. `AvailabilityProbe` answers *is the binary on
 * PATH*; `VersionProbe` answers *what `--version` prints*; {@link ProviderReference} answers *the
 * vendor's files name an account*; and `discovery.rs` — the closest — sends one `GET /models` and its
 * own header says "Not a validation". So a stale OAuth session, a revoked key and a dead proxy in
 * `ANTHROPIC_BASE_URL` all read as ready everywhere in CADRE and fail at the first real turn, with
 * the vendor's raw error, in a chat the reader had just started.
 *
 * # What a `pass` claims
 *
 * That the route {@link route} names authenticated and the vendor produced an assistant reply — no
 * more. It is **not** a claim about a model id: `set_model` answers success for ids no endpoint
 * serves, which is what {@link ProviderProfile.models} and the endpoint discovery command exist for.
 *
 * # Why it can be trusted to agree with a spawn
 *
 * The probe resolves its environment by calling the same `ProvidersStore::session_env` a spawn calls,
 * and drives the same SDK for each vendor. A probe that read those fields a second time could pass
 * while spawning still failed, which is the one outcome that would make this field worse than
 * nothing.
 *
 * **Never a credential.** A route name, a timestamp, an opaque key and the vendor's error text. The
 * cache key is derived from whether a token env var is *present*, never from its value — see the
 * daemon-side note, because a key derived from a secret is a secret at rest for no benefit.
 */
export const ProviderProbe = z.object({
  state: ProviderProbeState,
  /**
   * Which of `cli` | `settings-file` | `profile` actually answered — the mode as *resolved*, which
   * can differ from {@link MachineProvider.mode} when the selected one has nothing behind it.
   */
  route: ProviderAuthMode,
  /** When the verdict was reached. Absent while `unprobed`. */
  checkedAt: z.string().optional(),
  /**
   * Why it failed, **in the vendor's own words**. Composing a CADRE sentence here would throw away
   * the one thing that tells a person what to fix.
   *
   * Bounded by the daemon, because it is the one field here whose content comes from a process CADRE
   * does not control.
   */
  error: z.string().optional(),
});

/**
 * **There is deliberately no `key` field.**
 *
 * The daemon caches each verdict against a digest of what decided it, and an early draft put that
 * digest here so a reader could see *that* the world had moved. It is off the wire because of what
 * the digest has to cover: a **rotated credential must invalidate its own verdict**, and the only
 * input that moves when a profile's key is replaced while its id, name and endpoint stay put is the
 * token itself. `providerVersions` cannot help — `paths::provider_config_version` excludes token
 * values on purpose, because *that* token is handed to every viewer of a shared machine and a digest
 * over a secret sent to a non-owner is an offline oracle against which a guess can be checked.
 *
 * So the probe's digest covers the token and never leaves the daemon. On the machine itself it adds
 * no exposure at all: it lives beside `providers.json`, which holds the same token in plaintext, so
 * anyone who can read the digest can already read the secret. Raised by an independent review, which
 * was right that presence-only could not invalidate a rotation — and the answer was to move the
 * digest rather than to weaken it.
 */
export type ProviderProbe = z.infer<typeof ProviderProbe>;

/** One vendor's whole provider configuration on one machine: how it authenticates, and with what. */
export const MachineProvider = z.object({
  vendor: Vendor,
  mode: ProviderAuthMode,
  /** Which profile `mode: "profile"` means. Absent when there is none, or the mode is not that. */
  activeProfileId: z.string().optional(),
  profiles: z.array(ProviderProfile).default([]),
  /** What the installed CLI has. Absent when this daemon does not report it. */
  reference: ProviderReference.optional(),
  /**
   * What `settings-file` mode would supply, and from where. Absent when CADRE reads no settings
   * file for this vendor (gemini) or when the daemon is older than the field.
   */
  settingsFile: ProviderSettingsFile.optional(),
  /**
   * Which program this machine would launch for this vendor, and which build of it. Absent when the
   * daemon is older than the field — see {@link ProviderExecutable} on why the object is still sent
   * for a vendor that is not installed.
   */
  executable: ProviderExecutable.optional(),
  /**
   * Whether a real turn has proved this vendor works here.
   *
   * **Absent means the daemon predates probing**, and a client must read that as "no verdict is
   * coming" rather than as a failure — see {@link ProviderProbe} on why `unprobed` is a member
   * instead of this object being dropped.
   */
  probe: ProviderProbe.optional(),
  /**
   * **Claude only: live progress summaries for running subagents** (#1034). When on, each running
   * subagent gets a short model-written line about what it is doing, refreshed about every 30
   * seconds — the activity column of the Summary card. It costs a small extra model call per
   * running subagent each time, which is why it is **off unless the owner turns it on**. Absent
   * means off, and a vendor it does not apply to never carries it. Applies to sessions started
   * after the change.
   */
  progressSummaries: z.boolean().optional(),
  /**
   * **What this daemon knows about the provider itself** — its label, drivers, executable,
   * capabilities and model catalogue (Stage 4, provider registry). See `providers.ts`.
   *
   * Additive and optional in both directions: a daemon older than the field sends none, and a client
   * then reads the built-in {@link PROVIDERS} table it already ships; a client older than the field
   * strips the key. It is the seam a provider this build has never heard of will describe itself
   * through — every field inside is tolerant, so a richer descriptor never costs the row its parse.
   */
  descriptor: ProviderDescriptor.optional(),
});
export type MachineProvider = z.infer<typeof MachineProvider>;

/**
 * One vendor's **provider configuration as it currently stands on disk**, as an opaque token.
 *
 * {@link MachineModelVersion}'s mechanism applied to the file that holds credentials (#419), and
 * deliberately that one rather than a second of its own: two mechanisms guarding one setting
 * disagree eventually. Everything that schema says about opacity, hand edits and retry-idempotence
 * is true here word for word, so read it first.
 *
 * **What differs is what the token is computed over, and one exclusion is a rule.** It covers
 * exactly the fields {@link ProviderProfile} puts on the wire — the mode, the selection, and per
 * profile the id, name, base URL, model ids and `hasToken` — and **never a token's value**:
 *
 * - a digest over a stored secret is an offline oracle against which a guess can be checked, and
 *   this token goes to every client that may *read* the page, which on a shared machine includes
 *   people who may not write it. `ProviderProfile` has no `token` field for that reason, and a
 *   version derived from one would put it back through the side door;
 * - and there is nothing to compare anyway. A compare-and-swap protects a write **computed from** a
 *   snapshot, and the snapshot a client holds carries `hasToken` and no value. A `token` in
 *   {@link ProviderProfileInput} is therefore new intent rather than a re-statement of something
 *   read, and last-writer-wins on new intent is the right answer rather than a lost update.
 *
 * The presence bit is what makes the credential-losing edits refusable: a profile appearing or
 * vanishing, a token stored where there was none, a token cleared. What it cannot see is two people
 * typing *different new values* into one profile in the same window — stated rather than hidden,
 * because it is the one case in which neither party can observe what the other had.
 */
export const MachineProviderVersion = z.object({
  vendor: Vendor,
  /** Compared for equality and never parsed. Its derivation is the daemon's business. */
  version: z.string().min(1),
});
export type MachineProviderVersion = z.infer<typeof MachineProviderVersion>;

/**
 * The per-vendor provider tokens. **Optional, and absent means "this daemon does not offer the
 * check"** — an older build, exactly as {@link MachineModelVersionsField} documents.
 *
 * One entry per vendor rather than one for the file, so two people configuring *different* vendors
 * on one machine do not refuse each other for a race neither of them ran.
 */
export const MachineProviderVersionsField = z.array(MachineProviderVersion).optional();

/**
 * A vendor CADRE supports here but cannot launch, and why.
 *
 * The other half of `capabilities`. That field lists what a machine *can run*, so a vendor whose CLI
 * is missing must not appear in it — but dropping it silently answers "why is codex not offered?"
 * with nothing at all, and that question is asked by someone who has just had a spawn fail. So the
 * absence is stated, once, with the resolver's own message: it names the executable that was looked
 * for, and the two fixes (install it, or point `CADRE_CLAUDE_PATH`/`CADRE_CODEX_PATH` at it).
 *
 * Carried on `daemon.info.result` only. A local daemon is talking to someone who can act on the
 * answer; a relay client picking a remote machine only needs that machine's `capabilities` to have
 * stopped claiming the vendor, which it now has.
 */
export const VendorUnavailable = z.object({
  vendor: Vendor,
  /** Human-readable, actionable, and the same sentence the spawn would have failed with. */
  reason: z.string().min(1),
});
export type VendorUnavailable = z.infer<typeof VendorUnavailable>;

/** Does this advertisement say the machine can run `vendor` in `mode`? Absent = unknown, so `false`. */
export function advertisesMode(
  adapters: MachineCapability[] | undefined,
  vendor: Vendor,
  mode: SessionMode,
): boolean {
  return adapters?.some((entry) => entry.vendor === vendor && entry.mode === mode) ?? false;
}

/**
 * Which modes CADRE has an adapter for **at all**, per vendor — the *product* half of the question
 * {@link advertisesMode} answers the *per-machine* half of.
 *
 * The two are not interchangeable and the difference is the whole reason this exists. "This daemon
 * registered no pty adapter" is a property of one install and another machine may not share it;
 * "CADRE ships no codex pty adapter" is true of every machine there will ever be until one is
 * written, and a refusal that cannot tell the reader which of those it is has told them nothing they
 * can act on.
 *
 * **Codex has no `pty` entry, and that is a recorded boundary rather than a gap in this table**
 * (§5.3, measured against `codex-cli 0.147.0`; restated in the session-liveness design §7, which
 * requires it to "be reported, not hidden"). A PTY wrapper needs the native session id *before* the
 * first byte so the daemon can claim the transcript it is about to write; `claude` hands that over
 * with `--session-id` and Codex offers no equivalent for an interactive TUI.
 *
 * **`pty` now appears for no vendor either, and that is a gate rather than a boundary** (ACP
 * alignment design D9). The `pty` adapter holds the buggiest logic in the tree — the
 * paste-vs-submit timing heuristic, and an approval hook that fails *open* — so Preview ships
 * without it. The code is retained, not deleted: re-enabling it is this one table row, which is
 * exactly why the gate lives here instead of in a `#[cfg]` or a deletion commit. `modeRefusal`
 * says "gated for Preview" for that reason; see {@link modeRefusal}.
 *
 * **What turns back on when the `pty` row returns**, so that whoever restores it knows what to run
 * and does not have to discover it from a failure:
 *
 * - the 39 client unit tests behind `PTY_GATED` (`packages/client/src/test-support/pty-gate.ts`),
 *   automatically — that flag is derived from {@link TERMINAL_CAPABLE_VENDORS}, so no test is edited;
 * - `packages/client/e2e/pty-live-sync.spec.ts` — the live-PTY GUI suite (issue #211), which is *not*
 *   automatic: it needs a `claude` on the machine and spends real API calls, so it has its own config
 *   and is run by hand with `pnpm --filter @cadre/client test:pty-live`. It reads the gate off the
 *   daemon's own advertisement rather than off this table, and throws with both edits named when the
 *   daemon advertises no `claude/pty`.
 *
 * `gemini` runs in `acp` and nothing else (D11). There is no `sdk` row for it because `sdk` names
 * *the vendor's own Agent SDK driven as a subprocess*, which CADRE does not do for Gemini — the
 * ACP client adapter speaks JSON-RPC to `gemini --acp` instead.
 */
const VENDOR_MODES: Record<Vendor, readonly SessionMode[]> = {
  // Derived from each provider's enabled session drivers (`providers.ts`), so the D9 gate is now the
  // `enabled` flag on Claude's `claude-pty` driver rather than a row here.
  claude: providerModes("claude") as readonly SessionMode[],
  codex: providerModes("codex") as readonly SessionMode[],
  gemini: providerModes("gemini") as readonly SessionMode[],
};

/** Does CADRE have an adapter for this `(vendor, mode)` anywhere? See {@link VENDOR_MODES}. */
export function vendorCanRunMode(vendor: Vendor, mode: SessionMode): boolean {
  return VENDOR_MODES[vendor].includes(mode);
}

/**
 * The vendors CADRE can run in a terminal — **none, for Preview**. See {@link VENDOR_MODES}.
 *
 * Derived rather than declared, which is what makes D9's gate one edit: this list empties itself
 * when the `pty` rows go, and refills when they come back.
 */
export const TERMINAL_CAPABLE_VENDORS: readonly Vendor[] =
  PROVIDER_IDS.filter((vendor) => vendorCanRunMode(vendor, "pty"));

/**
 * Whether a vendor can be told to use a different model **without restarting the agent process** —
 * the product half of the question `session.setModel` asks, exactly as {@link VENDOR_MODES} is for
 * modes.
 *
 * This mirrors the `can_set_model` flag each adapter is registered with in
 * `crates/cadred/src/adapters.rs`, and it is a *registration-site* boolean there rather than a
 * per-session capability on the wire — deliberately, for the reason
 * `crates/cadre-adapter/src/contract.rs` argues at length: a capability gate that can disagree with
 * the running process fails silently, whereas a stale model list only produces the vendor error the
 * user would have got anyway. So there is nothing on the wire to read, and a client that wants to
 * offer a model picker has to know this the same way it knows {@link TERMINAL_CAPABLE_VENDORS}.
 *
 * **Declared, not derived from {@link VENDOR_MODES}.** In-place model change is a different axis
 * from which modes exist: `codex` runs in `sdk` just as `claude` does and still cannot do it,
 * because its app-server protocol has no equivalent of Claude's `set_model` control request.
 *
 * The cost of getting this wrong is not a broken switch but a **silent restart**: the daemon
 * computes the real rebind tier and a vendor that cannot change in place needs `T1`, which kills and
 * resumes the agent. `session.setModel` sends `acceptTier: "T0"`, so such a switch is *refused*
 * rather than performed — the daemon protects the user either way, and this table is what lets the
 * UI say so before the click instead of after it.
 */
const VENDOR_SETS_MODEL: Record<Vendor, boolean> = {
  claude: PROVIDERS.claude.capabilities.setsModel,
  codex: PROVIDERS.codex.capabilities.setsModel,
  gemini: PROVIDERS.gemini.capabilities.setsModel,
};

/**
 * Can this vendor's model be changed on a live conversation, no restart? See
 * {@link VENDOR_SETS_MODEL}.
 *
 * `undefined` answers `false`: a summary with no vendor is a session this build cannot reason
 * about, and offering an in-place switch for it would be a guess about a process it cannot name.
 */
export function vendorCanSetModel(vendor: Vendor | undefined): boolean {
  return vendor === undefined ? false : VENDOR_SETS_MODEL[vendor];
}

/**
 * Which vendors can be asked for their MCP roster *again*, on a session that is already running.
 *
 * Declared here for the same reason {@link VENDOR_SETS_MODEL} is: it mirrors a capability the
 * adapter expresses by having the method (`AgentSession::refresh_mcp`), and a client deciding which
 * affordance to draw needs the answer before the click rather than as a refusal after it.
 *
 * - `codex` has `mcpServerStatus/list`, which its driver already calls when a server finishes
 *   starting. Asking again costs one request.
 * - `claude` reports its roster once, on the `init` frame. The SDK **does** expose a re-query —
 *   `mcpServerStatus()`, over `subtype: "mcp_status"` (`sdk.d.ts`, 0.3.287) — but CADRE's host
 *   (`packages/claude-host/src/session.mjs`) does not relay it, and only `init`'s list reaches the
 *   adapter today. So this is CADRE's limitation rather than the vendor's: a re-query is available
 *   to build, and until it is, the only way to learn anything new about a claude session's MCP
 *   servers is to start the process again.
 *
 * A re-query is **not** a reconnect on either vendor: it reports where the servers stand, and a
 * server that failed at startup is still failed. What reconnects is {@link RebindTarget.restart}.
 */
const VENDOR_REQUERIES_MCP: Record<Vendor, boolean> = {
  claude: PROVIDERS.claude.capabilities.requeriesMcp,
  codex: PROVIDERS.codex.capabilities.requeriesMcp,
  gemini: PROVIDERS.gemini.capabilities.requeriesMcp,
};

/**
 * Can this vendor's MCP roster be re-queried on a live session? See {@link VENDOR_REQUERIES_MCP}.
 *
 * `undefined` answers `false`, as {@link vendorCanSetModel} does: a session this build cannot name
 * the vendor of is one whose capabilities it is guessing at.
 */
export function vendorCanRequeryMcp(vendor: Vendor | undefined): boolean {
  return vendor === undefined ? false : VENDOR_REQUERIES_MCP[vendor];
}

/**
 * Why a mode could not be executed, for a caller that has to **branch** rather than read English.
 *
 * An {@link openEnum} rather than a `z.enum` on the wire: a reason added later must not make an
 * older peer's parse fail, so a reader treats an unrecognised value as "refused, reason
 * unspecified" and keeps the value itself for display. This list is what *this build* knows.
 *
 * It used to be this array beside a bare `z.string()`, with the tolerance stated only in prose —
 * one of the three ad-hoc spellings {@link openEnum} replaced.
 */
export const MODE_REFUSAL_REASONS = [
  /**
   * CADRE ships no adapter for this `(vendor, mode)` pair anywhere. A **boundary of the product**:
   * retrying, choosing another machine or restarting the daemon changes nothing, so the only honest
   * answer is what the conversation *can* be instead.
   */
  "vendor-has-no-adapter",
  /**
   * The pair exists in CADRE and *this daemon* registered nothing for it — the `node-pty` that
   * failed to load (`cli/src/host.ts` probes and warns). A property of one install; another machine
   * may well offer it.
   */
  "not-registered-here",
  /**
   * The conversation exists, but CADRE cannot **adopt** it: this vendor is driven over ACP, and
   * take-over is native-only (ACP alignment design D12).
   *
   * A third reason rather than a flavour of the first two, because it answers a different
   * question. Those two are about a `(vendor, mode)` *adapter*; this one is about **acquiring a
   * conversation CADRE did not start**. The deciding argument is upstream of the protocol: mirror
   * discovery finds sessions by tailing vendor transcript files, and an ACP agent need not write
   * one — so mapping take-over onto `session/load` would specify a path discovery never reaches.
   * A fresh session with this vendor is unaffected and is what the message points at.
   */
  "takeover-not-supported",
  /**
   * The conversation is a **subagent's** — a child the agent itself started (Claude's `Agent` tool,
   * Codex's `spawn_agent`), adopted by discovery as a session linked to its parent. Nothing outside
   * the agent can drive it: no vendor offers a channel into a running subagent, and neither offers
   * to resume one by its own id. So it cannot be awakened, taken over or written to; it is read here
   * and steered from the parent chat. See `docs/superpowers/specs/2026-09-03-native-subagents-design.md`.
   */
  "subagent-read-only",
] as const;
export const ModeRefusalReason = openEnum(MODE_REFUSAL_REASONS);
export type ModeRefusalReason = OpenEnum<(typeof MODE_REFUSAL_REASONS)[number]>;

/** A refusal that names its reason twice: once for a person, once for a program. */
export interface ModeRefusal {
  reason: ModeRefusalReason;
  message: string;
}

/** The product name a refusal spells (`Gemini CLI`, not the UI's `Gemini`). See `providers.ts`. */
const VENDOR_LABELS: Record<Vendor, string> = {
  claude: PROVIDERS.claude.productName,
  codex: PROVIDERS.codex.productName,
  gemini: PROVIDERS.gemini.productName,
};

/**
 * Which vendors CADRE drives over the Agent Client Protocol, as opposed to a native driver.
 *
 * Derived from {@link VENDOR_MODES} rather than declared, for the same reason
 * {@link TERMINAL_CAPABLE_VENDORS} is: a hand-written list is a second place to update, and the
 * one that gets forgotten is the one a take-over path reads.
 */
export const ACP_VENDORS: readonly Vendor[] =
  PROVIDER_IDS.filter((vendor) => vendorCanRunMode(vendor, "acp"));

/**
 * Why this conversation cannot be **taken over**, or `undefined` when it can be.
 *
 * D12: take-over stays native-only. Every other refusal in this file is about starting a binding;
 * this one is about acquiring a conversation CADRE did not start, which is a different question
 * with a different cause — see the `takeover-not-supported` entry of {@link MODE_REFUSAL_REASONS}.
 *
 * Keyed on {@link ACP_VENDORS} rather than on a literal, so a second ACP vendor inherits the
 * refusal instead of silently reaching a code path nobody thought about for it.
 */
export function takeoverRefusal(vendor: Vendor): ModeRefusal | undefined {
  if (!ACP_VENDORS.includes(vendor)) return undefined;
  const name = VENDOR_LABELS[vendor];
  return {
    reason: "takeover-not-supported",
    message: `CADRE cannot take over an existing ${vendor} conversation. ${name} is driven over `
      + "the Agent Client Protocol, and taking a conversation over means finding it first — which "
      + "CADRE does by tailing the transcript files a vendor writes under its own home directory. "
      + "An ACP agent need not write one, so there is nothing to adopt and nothing another machine "
      + `will do better. Start a new ${vendor} session instead; it will be CADRE's from the first `
      + "turn.",
  };
}

/**
 * Why a **subagent's** conversation cannot be awakened, taken over or written to.
 *
 * Not vendor-conditional, unlike {@link takeoverRefusal}: the cause is the same for every vendor
 * that has subagents at all. A child is the agent's own — Claude Code's `/tasks` panel is the one
 * place a person can type into one, and only from inside the TUI that runs it; Codex drives its
 * children through its own tools alone. CADRE mirrors the transcript and says where to steer.
 */
export function subagentRefusal(vendor: Vendor): ModeRefusal {
  const name = VENDOR_LABELS[vendor];
  return {
    reason: "subagent-read-only",
    message: `A subagent that ${name} started for itself, read-only here: nothing outside `
      + `${name} can send to a running subagent or resume one by its own id. Steer it from the parent `
      + "chat instead - the agent that started it is the one that can talk to it.",
  };
}

/**
 * Why `(vendor, mode)` cannot be executed, said the same way at every surface that has to say it.
 *
 * Spelled once in the protocol rather than at each daemon call site because the two call sites are a
 * rebind and an awaken, they are reached by the *same* click in the client (asking for the terminal
 * view either restarts a live binding or wakes a dead conversation into one), and two hand-written
 * sentences for one fact is how a user comes to believe they are two different problems.
 *
 * `available` is what this daemon can actually run for the vendor, so the `not-registered-here` arm
 * can say what is left instead of only what is missing.
 */
export function modeRefusal(
  vendor: Vendor,
  mode: SessionMode,
  available: readonly SessionMode[],
): ModeRefusal {
  const name = VENDOR_LABELS[vendor];
  if (!vendorCanRunMode(vendor, mode)) {
    // Named as a limitation with a stated cause and a stated alternative. "No adapter" alone reads
    // as breakage, and a user who reads breakage retries, switches machines, and files a bug —
    // three things that cannot work.
    //
    // The `pty` arm no longer says anything per vendor, because since D9 the answer no longer
    // varies by vendor: the mode is gated off for all of them. (Codex's own separate reason for
    // never having had one — no way to tie an interactive TUI to a known conversation id before
    // the first byte — is recorded on {@link VENDOR_MODES}, where it will be needed again if the
    // gate lifts.)
    const runnable = [...VENDOR_MODES[vendor]].join(", ") || "nothing";
    return {
      reason: "vendor-has-no-adapter",
      message: mode === "pty"
        ? "Terminal (pty) bindings are gated off for the CADRE Preview, so this conversation "
          + "cannot run in a terminal — only as a chat (sdk) binding. The terminal adapter is "
          + "retained rather than removed, but its paste-versus-submit timing heuristic and its "
          + "fail-open approval hook are the two least trustworthy paths in CADRE, and shipping "
          + "them unsupported would be worse than not shipping them. This is a product decision, "
          + "not a failure of this session, and no other machine will do better."
        : `CADRE has no ${mode} adapter for ${vendor}, so this conversation cannot run in ${mode} `
          + `mode. ${name} runs in: ${runnable}.`,
    };
  }
  return {
    reason: "not-registered-here",
    message: `mode ${mode} has no adapter on this daemon (it has: ${[...available].join(", ") || "none"} `
      + `for ${vendor}). ${name} can run in ${mode} mode where an adapter for it loads, so another `
      + "machine may offer one.",
  };
}

/**
 * One MCP server, per conversation.
 *
 * Deliberately shaped like the vendors' own config (`type`/`command`/`args`/`env` for stdio,
 * `type`/`url`/`headers` for the network transports) so it can be handed to the SDK's `mcpServers`
 * option or written to a `--mcp-config` file with no translation. `stdio` carries no `type` in the
 * vendors' own files, so it is optional here for the same reason.
 */
export const McpServerConfig = z.union([
  z.object({
    type: z.literal("stdio").optional(),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string()).optional(),
  }),
  z.object({
    type: z.enum(["sse", "http"]),
    url: z.string().min(1),
    headers: z.record(z.string()).optional(),
  }),
]);
export type McpServerConfig = z.infer<typeof McpServerConfig>;

/**
 * One axis of a terminal size.
 *
 * Bounded rather than merely positive: these numbers are handed to a real PTY, where a
 * multi-thousand-column terminal is an allocation the daemon makes on a client's word. 1000x1000 is
 * far past any display and still cheap.
 */
const TerminalAxis = z.number().int().positive().max(1000);

/**
 * The typed subset of `session.spawn`'s `args`.
 *
 * `args` stays an open record — adapters take vendor-specific keys (`resume`, `forkSession`,
 * `resumeThreadId`, `pathToClaudeCodeExecutable`) and the daemon must keep forwarding whatever it
 * does not recognise. What this schema adds is that the four keys the binding is *made of* now have
 * a declared shape, so a malformed `env` is rejected at the protocol boundary instead of reaching a
 * subprocess spawn as `undefined`.
 */
export const SpawnArgs = z
  .object({
    adapterId: z.string().min(1).optional(),
    /** Vendor-neutral model identifier. Each adapter maps it to its own option. */
    model: z.string().min(1).optional(),
    /**
     * Extra environment for the agent process, merged *over* the daemon's own. This is how an
     * endpoint override reaches the vendor; see {@link endpointEnv}.
     */
    env: z.record(z.string()).optional(),
    /** Per-conversation MCP servers, by name. */
    mcpServers: z.record(McpServerConfig).optional(),
    /** Base URL for the vendor's API — the "GPT behind Claude" lever (§11). */
    endpoint: z.string().min(1).optional(),
    mode: SessionMode.optional(),
    /**
     * How much of CADRE's approval gate this conversation starts with switched off. See
     * {@link PermissionMode}; absent is {@link DEFAULT_PERMISSION_MODE}, which is `ask`.
     */
    permissionMode: PermissionMode.optional(),
    /** Terminal size for a `pty` binding (§7.3). Ignored in every other mode. */
    cols: TerminalAxis.optional(),
    rows: TerminalAxis.optional(),
  })
  .passthrough();
export type SpawnArgs = z.infer<typeof SpawnArgs>;

/**
 * Vendor CLI flags a caller may not smuggle through `args.cliArgs`.
 *
 * `cliArgs` is the raw argv escape hatch: the `pty` adapter appends it **verbatim, last** to the
 * command line it builds (`claudePtyArgv`), after the `--session-id <uuid>` the daemon minted. So a
 * caller-supplied identity flag wins at the vendor CLI and silently decouples the running process
 * from the conversation CADRE believes it is executing — the transcript path is derived for one id
 * while the CLI writes another, the structure channel tails a file nobody writes, and
 * `pinnedNativeId` (the guard that refuses a second CLI on a transcript a surviving terminal still
 * holds) never sees it, because it reads the *structured* args and not this array.
 *
 * Here rather than in the CLI, and that is the whole point of this table: `cadre run` refusing these
 * only binds `cadre run`. The daemon is where `session.spawn` arrives from every caller — the desktop
 * app, a script, a relay peer, a front-end not written yet — so the namespace has to be reserved at
 * the surface that launches the process. It lives in `@cadre/protocol` beside {@link SpawnArgs},
 * whose contract it qualifies ("an open record, except these"), next to {@link endpointEnv}, which is
 * the existing precedent for vendor-CLI knowledge in this package.
 *
 * **Per vendor, not one flat set**, because the same spelling means different things: `-c` is
 * `--continue` for `claude` and `--config <key=value>` for `codex` (`codex --help`, 0.147.0), so a
 * shared list would refuse an ordinary Codex config override as an identity smuggle.
 *
 * The claude entries, each verified against `claude --help` (2.1.218) rather than assumed:
 *
 * - `--session-id` — names the conversation outright; the daemon mints this one itself (§3.1).
 * - `--resume` / `-r`, `--continue` / `-c` — join a *different* conversation.
 * - `--fork-session` — branches to a new id the daemon is never told; §3.3 measured that forking
 *   also discards file-history/undo state, which is why a rebind never does it.
 * - `--from-pr` — measured, not read off the help text: under a PTY, `claude --session-id <uuid>
 *   --from-pr 999999` ignored the pinned id and opened the interactive **Resume session** picker. It
 *   is the same capability as `--resume` under a name the CLI-side list did not know about, which is
 *   exactly the hole a client-side allowlist leaves.
 * - `--settings` / `--setting-sources` — the *approval gate*, not the conversation's identity, and
 *   the first entry here that guards a security control rather than a lie about which conversation
 *   is running. A `pty` binding installs its `PreToolUse` hook through `--settings`
 *   (`pty/approval-hook.ts`); a caller-supplied one arriving in `cliArgs` would be a second
 *   `--settings` on the same command line, and whichever the CLI honours, the answer must not be
 *   "the caller's". `claudePtyArgv` also appends CADRE's copy *after* `cliArgs` so the ordering
 *   cannot be lost — two locks, because this one lives in a different package from the adapter and
 *   a caller reaching the adapter directly passes only through that one.
 *   `--setting-sources` was reserved on an **unmeasured** risk — it selects which setting *sources*
 *   load (`user,project,local`), and whether narrowing it also drops an explicit `--settings` had
 *   not been tested, so the uncertainty was resolved in the fail-closed direction. **It has since
 *   been measured, and the risk is not real.** Against 2.1.218, `--setting-sources ""` beside
 *   `--settings <json>`: the `--settings` hook still fired, while a hook installed in the *user*
 *   source stopped firing — which is what proves the flag was honoured rather than ignored, and that
 *   an explicit `--settings` is not one of the sources it gates
 *   (`docs/superpowers/specs/2026-08-11-pty-approval-hook-spike-findings.md`, addendum Q1).
 *   The reservation is kept anyway, now on a smaller and honestly-stated ground: the flag silently
 *   changes which settings a session runs under, and one measured build of somebody else's CLI is
 *   not a contract. It no longer stands on a danger that turned out not to exist.
 * - `--` — the end-of-options marker, and the reason "append CADRE's `--settings` last" is not on
 *   its own a defence. **Measured** against 2.1.218: `claude -- --version` printed no version and
 *   started a session instead, so everything after `--` is a positional prompt. A caller passing
 *   `cliArgs: ["--"]` would therefore turn CADRE's trailing `--settings <json>` into prompt text —
 *   the CLI starts happily, the approval hook is never installed, and under `bypassPermissions`
 *   every tool call runs ungated. Nothing about that failure is visible: the session looks normal
 *   and the gate is simply not there. Found by review, then measured before it was believed.
 *
 * **What this table does not defend against, stated so nobody mistakes its scope**: the caller who
 * spawns the session. `SpawnArgs.env` reaches the child process, and a caller who can set
 * `ANTHROPIC_BASE_URL` has already pointed the agent at a model of their choosing — a strictly
 * larger capability than disabling an approval hook. The gate exists against the *agent* (a model
 * that decides to run something) and against other local processes, not against the human who
 * started the session and who is, by construction, its owner.
 *
 * Deliberately **not** reserved, having been examined:
 *
 * - `--no-session-persistence`, which would disable the transcript that `pty` mode depends on as its
 *   only structured channel (invariant I4). The same PTY probe answered it: the CLI exits with
 *   *"--no-session-persistence can only be used with --print mode."* — a loud failure at launch, not
 *   a session that runs with a silently empty event stream, so there is nothing here to hide.
 *   **That reasoning holds for this table and does not generalise**: the SDK reaches the same
 *   capability through an option key rather than a flag, where it is silent instead of loud, and
 *   `cliArgs` is not the escape hatch it arrives through — see {@link RESERVED_ARG_KEYS}.
 * - The structured `continue` / `forkSession` / `sessionId` **args keys**. The `pty` adapter ignores
 *   every key it has not modelled, and the SDK adapter's own option intake rejects `sessionId`
 *   together with `continue` or `resume`. `resume` and `resumeThreadId` stay caller-supplied on
 *   purpose: they are the *modelled* resume path, and `pinnedNativeId` is the guard written for them.
 *
 * Codex is empty, and that is a finding rather than an omission: its identity lives in
 * **subcommands** (`codex resume`, `codex fork`), its interactive flag set carries none, and no
 * adapter feeds it `cliArgs` today. Reserving bare words like `resume` there would refuse a legal
 * prompt (`codex "resume the build"`) to guard a path that does not exist yet.
 *
 * **Gemini's entries guard the approval gate, not conversation identity**, which is the `--bare`
 * class rather than the `--session-id` class. In ACP mode a conversation is named by a
 * `sessionId` the *agent* mints in its `session/new` reply — there is no flag that joins one, so
 * there is no identity to smuggle. What there is, is a flag that stops the agent asking:
 * `--yolo` / `-y` and `--approval-mode yolo` make Gemini CLI auto-accept, and an agent that never
 * sends `session/request_permission` produces a CADRE session whose approval trail is empty
 * because nothing was ever asked — indistinguishable, from the outside, from a session where
 * nothing needed approval.
 *
 * **These three are read from Gemini CLI's documented flag set and are not measured**, because no
 * `gemini` was installed on the machine where this was written. That is the same fail-closed call
 * `--setting-sources` was originally reserved on, and it is stated here for the same reason: a
 * reservation resting on an unverified reading should say so, so that whoever can run the binary
 * knows what to check rather than inheriting it as a fact.
 */
export const RESERVED_CLI_FLAGS: Record<Vendor, readonly string[]> = {
  claude: [
    "--session-id", "--resume", "-r", "--continue", "-c", "--fork-session", "--from-pr",
    "--settings", "--setting-sources",
    // Reserved for the *approval gate*, not for conversation identity — the only entry here
    // that is. `claude --help` (2.1.218) is ambiguous about it, promising "Minimal mode: skip
    // hooks, LSP, plugin sync…" a few lines above "`--settings`… settings still apply", so it
    // was measured rather than read. Two runs, identical but for this flag, with a `PreToolUse`
    // command hook supplied through `--settings` and a prompt that makes the model use a tool:
    //
    //   --settings <hook>          → hook fired 5 times, tool ran
    //   --settings <hook> --bare   → hook never fired,   tool ran
    //
    // CADRE's gate *is* a `PreToolUse` hook installed through `--settings`
    // (`packages/adapter/src/pty/approval-hook.ts`), so `--bare` suppresses the gate while
    // leaving the session looking entirely ordinary. That is the same failure `--settings` and
    // `--` are reserved against, reached through a flag that was not.
    "--bare",
    // The SDK path's approval gate by name (#893): prompts reach CADRE through
    // `--permission-prompt-tool stdio`, and a second one in `cliArgs` could route them to any other
    // handler while the resolved mode still reads `default`. Not measured; reserved fail-closed
    // because it is CADRE's own plumbing. `crates/cadre-protocol/src/binding.rs` carries the rest.
    "--permission-prompt-tool",
    // `claude --help` (2.1.280): --safe-mode disables hooks, and only policy settings still apply;
    // CADRE's pty gate is a `--settings` hook. Read off the help text, not measured (#893).
    "--safe-mode",
    "--",
  ],
  codex: [],
  gemini: ["--yolo", "-y", "--approval-mode"],
};

/**
 * Short options whose value may be **attached to the same token**, so everything after them in a
 * cluster is a value rather than more flags.
 *
 * This table exists because comparing whole tokens is not enough, and that is measured rather than
 * reasoned: `claude --session-id <uuid> -r<uuid>` refused to start with *"--session-id can only be
 * used with --continue or --resume if --fork-session is also specified"* — proof that `-r<value>`
 * is `--resume <value>` even though the token equals neither `-r` nor `-r=…`. `-pc` produced the
 * same refusal, proving short options **cluster**. A whole-token comparison therefore had two live
 * bypasses of the reservation above, both of which repoint the conversation.
 *
 * Scanning a cluster has to stop somewhere, or `-wcache` (`--worktree cache`) would be refused for
 * containing a `c`. Measured again: `-dc` and `-wcr` both started normally, so a value-taking short
 * really does swallow the rest of its token. Every claude short is listed here by its `<value>` /
 * `[value]` marker in `claude --help` (2.1.218): `-d`, `-n`, `-r`, `-w`. The booleans — `-c`, `-h`,
 * `-p`, `-v` — are not, so scanning continues past them.
 *
 * Codex has no entry because it has no reserved short to find.
 *
 * Gemini has one, and it is here to prevent a **false** refusal rather than to enable a true one.
 * Its single reserved short is the boolean `-y`, so with an empty string a cluster like `-pyolo`
 * — which is `--prompt yolo` — would be scanned past the `p` and refused for the `y` it contains.
 * The value-taking shorts in Gemini CLI's documented help are `-e`, `-i`, `-m`, `-o`, `-p`;
 * listing them stops the scan where the value starts. **Documented, not measured** (no `gemini`
 * on the machine where this was written), and erring in the direction of a false *refusal* would
 * have been the safer error had this list been about identity — it is not, so a missing entry
 * here costs a user a legal prompt.
 */
const VALUE_ATTACHING_SHORTS: Record<Vendor, string> = {
  claude: "dnrw",
  codex: "",
  gemini: "eimop",
};

/**
 * The first reserved flag in a spawn's `cliArgs`, or undefined when there is none.
 *
 * Three token shapes, because the vendor's parser accepts three:
 *
 * - `--flag` and `--flag=value` — compared on the part before the `=`.
 * - `-abc` — a **cluster** of short flags, scanned left to right and stopped at the first one that
 *   attaches its value (see {@link VALUE_ATTACHING_SHORTS}), because everything after that is the
 *   value and not a flag.
 * - anything else (a bare value, a positional) — not a flag, and skipped.
 *
 * `--` is matched by the `--flag` branch (it starts with `--`, and splitting on `=` leaves it
 * unchanged), which is what lets it be *reserved* rather than skipped. It is not a flag the vendor
 * acts on — it is the marker that stops the vendor acting on any flag after it, which for `claude`
 * is measured: `claude -- --version` starts a session instead of printing a version. The comment
 * here used to list `--` among the tokens this function ignores; it never did ignore it, and now
 * that must not change.
 *
 * Deliberately over-eager in two places, both costing a caller an argument they can rephrase rather
 * than costing a conversation: a reserved spelling sitting in another flag's *value position*
 * (`--model --resume`) is refused, and so is one after a standalone `--`, which the vendor's parser
 * would treat as a positional. Honouring `--` here would mean this function and the vendor's parser
 * had to agree about end-of-options for the refusal to be sound, and the one that is wrong is the
 * one that lets a `--resume` through.
 */
export function reservedCliFlag(vendor: Vendor, args: Record<string, unknown> | undefined): string | undefined {
  const cliArgs = args?.["cliArgs"];
  if (!Array.isArray(cliArgs)) return undefined;
  const reserved = new Set(RESERVED_CLI_FLAGS[vendor]);
  const attaching = VALUE_ATTACHING_SHORTS[vendor];
  for (const arg of cliArgs) {
    if (typeof arg !== "string" || !arg.startsWith("-")) continue;
    if (arg.startsWith("--")) {
      const flag = arg.split("=")[0] ?? arg;
      if (reserved.has(flag)) return flag;
      continue;
    }
    for (const character of arg.slice(1)) {
      if (reserved.has(`-${character}`)) return `-${character}`;
      if (attaching.includes(character)) break;
    }
  }
  return undefined;
}

/**
 * Why the flag was refused, in one sentence every caller gets — the desktop app, a script, `cadre
 * run`, a relay peer.
 *
 * A **refusal**, not a silent strip, and the choice is deliberate. Stripping would run a command
 * line the caller did not ask for: `--resume X` removed does not mean "resume nothing", it means
 * "start a different conversation", so a strip trades a visible error for an invisible wrong answer
 * — the same lie the reservation exists to prevent, arrived at from the other side. A strip is also
 * only honest if it announces itself, and an announcement plus a session that does not match the
 * request is a refusal with extra steps. And nothing legitimate is blocked: every capability behind
 * these flags has a modelled door (`args.resume` / `args.resumeThreadId` for a resume,
 * `conversationId` to continue a durable conversation, `session.rebind` to move one), which the
 * message names so a refused caller is redirected rather than stopped.
 */
/** Claude's reserved flags that guard the approval gate rather than conversation identity. */
const CLAUDE_GATE_FLAGS: readonly string[] = [
  "--settings", "--setting-sources", "--bare", "--permission-prompt-tool", "--safe-mode", "--",
];

export function reservedCliFlagRefusal(flag: string, vendor: Vendor): string {
  // Gemini's reservations are the *approval-gate* class, not the identity class, so the identity
  // sentence below would be a false explanation — there is no `gemini` flag that joins an existing
  // conversation, because in ACP mode the agent mints the session id. Naming the wrong cause is
  // worse than naming none: it sends the reader to `args.resume`, which does not exist here.
  if (vendor === "gemini") {
    return `${flag} is reserved by the daemon and cannot be passed in args.cliArgs: it turns off `
      + "Gemini CLI's own permission prompting, and an agent that never asks produces a CADRE "
      + "session whose approval trail is empty because nothing was ever requested — which reads "
      + "exactly like a session that needed no approvals. Approvals are the daemon's to arbitrate; "
      + "if you want them relaxed, relax them in CADRE where the decision is recorded against a "
      + "person.";
  }
  // Claude's gate-class entries likewise: naming a conversation would be a false explanation (#893).
  if (vendor === "claude" && CLAUDE_GATE_FLAGS.includes(flag)) {
    return `${flag} is reserved by the daemon and cannot be passed in args.cliArgs: CADRE's approval `
      + "gate depends on it, and passing it would let tool calls run without that gate asking anyone "
      + "while the session looks ordinary. Approvals are the daemon's to arbitrate; if you want them "
      + "relaxed, choose a permission mode in CADRE, where the decision is recorded.";
  }
  return `${flag} is reserved by the daemon and cannot be passed in args.cliArgs: it decides which `
    + `${vendor} conversation the process joins, and cliArgs is appended after the identity the `
    + `daemon minted — so the CLI would silently write a different transcript than the one CADRE is `
    + `tracking, past the guard that refuses two CLIs on one transcript. Resume through `
    + `args.${vendor === "claude" ? "resume" : "resumeThreadId"}, continue a durable conversation `
    + `with session.spawn's conversationId, or fork it.`;
}

/**
 * Spawn `args` **keys** — not CLI flags — whose value would switch off a guarantee the daemon makes
 * about the session, per vendor.
 *
 * `SpawnArgs` is `.passthrough()` and every adapter spreads what it does not model straight into the
 * vendor's own option intake (`claude/adapter.ts`: `...(opts.args ?? {})`), so the structured record is
 * a second escape hatch beside `cliArgs` — and {@link reservedCliFlag} cannot see into it. It scans an
 * array of argv tokens; an SDK option key is not a token and never will be. So this is a sibling
 * check rather than another row in {@link RESERVED_CLI_FLAGS}, enforced at the same two surfaces
 * (`session.spawn`, and a T1 rebind that relaunches stored args), because it is the same rule about
 * *launching* applied to the other door.
 *
 * **The value matters, not the key.** `persistSession: true` is the SDK's own default and must stay
 * legal; only `false` is refused. A key-only table would refuse callers who are asking for exactly
 * what they would get anyway.
 *
 * The one claude entry, and why it is not the `--no-session-persistence` case already examined above:
 *
 * - `persistSession: false` (`@anthropic-ai/claude-agent-sdk`, "disables session persistence to disk.
 *   Sessions will not be saved to ~/.claude/projects/ and cannot be resumed later") defeats
 *   **durability layers 2 and 3** (§2.2). Layer 2 mirrors the vendor's own transcript into
 *   `~/.cadre/transcripts` — `SessionManager.captureTranscript` locates the vendor file and copies it,
 *   so with nothing written there is nothing to mirror. Layer 3 restores that copy before a T1 rebind
 *   asks the vendor to resume from it (`restoreTranscript`, then `resume: nativeId`), so a
 *   conversation spawned this way cannot be rebound either. Both fail as *absence*: the session runs,
 *   the chat renders, and the loss is discovered later by somebody trying to resume a conversation
 *   that no longer exists anywhere.
 *
 *   The `pty` spelling of the same capability is a **loud** failure — the CLI refuses to start with
 *   `--no-session-persistence` outside `--print` mode — which is why the flag is deliberately absent
 *   from {@link RESERVED_CLI_FLAGS}. Under the SDK there is no such refusal. Reserved for every
 *   vendor mode rather than only `sdk`, for the same reason the flag table is: a binding's mode is
 *   changeable by rebind, so a rule keyed on the mode a session happens to start in is a rule that
 *   stops holding the moment somebody switches.
 *
 * Codex also reserves `persistSession: false`: the adapter maps this internal probe option to
 * `thread/start.ephemeral`. Ordinary sessions must keep their transcript for resume and archive.
 *
 * Gemini has no option intake to smuggle into: the ACP client adapter does not spread args into
 * anything — it builds a `session/new` request out of `cwd` and `mcpServers` and drops the rest —
 * so the second escape hatch this table guards does not exist for it. If that ever changes, this
 * row is where the change has to be answered.
 */
const RESERVED_ARG_VALUES: Record<Vendor, Readonly<Record<string, (value: unknown) => boolean>>> = {
  claude: { persistSession: (value) => value === false },
  codex: { persistSession: (value) => value === false },
  gemini: {},
};

/** The reserved key names, for tests and for anything that wants to state the namespace. */
export const RESERVED_ARG_KEYS: Record<Vendor, readonly string[]> = {
  claude: Object.keys(RESERVED_ARG_VALUES.claude),
  codex: Object.keys(RESERVED_ARG_VALUES.codex),
  gemini: Object.keys(RESERVED_ARG_VALUES.gemini),
};

/**
 * The spawn `args` keys only `session.branch` sets (#1027): where a native fork cuts. Refused on
 * `session.spawn` whatever the value and the vendor. The twin of `BRANCH_ARG_KEYS` in
 * `crates/cadre-protocol/src/binding.rs`, which says why.
 */
export const BRANCH_ARG_KEYS: readonly string[] = ["resumeSessionAt", "forkThreadId", "forkLastTurnId"];

/** The first {@link BRANCH_ARG_KEYS} key `args` carries as its own, or undefined. */
export function reservedBranchArg(args: Record<string, unknown> | undefined): string | undefined {
  if (args === undefined || args === null) return undefined;
  return BRANCH_ARG_KEYS.find((key) => Object.prototype.hasOwnProperty.call(args, key));
}

/** Why the key was refused. The twin of `reserved_branch_arg_refusal`. */
export function reservedBranchArgRefusal(key: string): string {
  return (
    `args.${key} is reserved by the daemon: it says where a branched conversation is cut, and `
    + "only session.branch may set it. Branch the conversation instead."
  );
}

/**
 * The first reserved `args` key whose value is refused, or undefined when there is none.
 *
 * Own-property lookup on a plain record: `args` arrives from the wire, so a key inherited from
 * `Object.prototype` is not a value the caller set and must not be judged as one.
 */
export function reservedSpawnArg(
  vendor: Vendor,
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (args === undefined || args === null) return undefined;
  const reserved = RESERVED_ARG_VALUES[vendor];
  for (const key of Object.keys(reserved)) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue;
    if (reserved[key]?.(args[key]) === true) return key;
  }
  return undefined;
}

/**
 * Why the key was refused — a **refusal**, not a silent override, for the mirror image of the reason
 * {@link reservedCliFlagRefusal} does not strip.
 *
 * Forcing `persistSession: true` would be the more convenient answer and it is the wrong one: the
 * caller asked for a conversation that leaves nothing on disk, and quietly writing their transcript
 * to `~/.claude/projects` anyway is a privacy decision taken on their behalf without telling them.
 * Refusing states the incompatibility — CADRE's durability guarantees are built on that file — and
 * leaves the choice where it belongs.
 */
export function reservedSpawnArgRefusal(key: string, vendor: Vendor): string {
  return `args.${key} is reserved by the daemon and cannot be set to that value: it stops ${vendor} `
    + `writing the transcript CADRE's durability layers are built on — the local transcript vault has `
    + `nothing to mirror, and a rebind cannot resume a conversation the vendor never persisted. `
    + `Spawn without it, or accept that this conversation has no durable history and say so `
    + `explicitly by not asking CADRE to manage it.`;
}

/**
 * The ephemeral half of the split (design §2): how a conversation is *currently* executed.
 *
 * At most one is live per conversation (invariant I1). `vendor` is here rather than on the
 * conversation precisely because a T2 transplant changes it while the conversation continues.
 */
export const BindingSpec = z.object({
  vendor: Vendor,
  mode: SessionMode,
  model: z.string().min(1).optional(),
  /**
   * How much of the approval gate is off. On the binding rather than beside it because it is part
   * of *how* this conversation is being executed, which is what makes a change to it a rebind —
   * and therefore what makes it arrive at every other window through `binding_changed` rather than
   * through a field only the client that set it knows about. An ungated session that looked gated
   * in the next window would be the worst version of this feature.
   *
   * Absent means {@link DEFAULT_PERMISSION_MODE}: a daemon that predates the field asks about
   * everything, which is the safe reading and also the true one.
   */
  permissionMode: PermissionMode.optional(),
  endpoint: z.string().min(1).optional(),
  /** MCP server names, sorted. The configs live in the spawn args; this is the identity. */
  mcp: z.array(z.string()).optional(),
  /**
   * Terminal size, present only for a `pty` binding (§7.3).
   *
   * On the binding rather than on a view because the size is fixed when PTY mode is entered and
   * every viewer letterboxes against it. The alternatives — smallest-common, or lease-holder-wins —
   * make each viewer's screen depend on who else is watching and reflow N screens when one pane
   * moves. The consequence, which is the point, is that changing the size is a *rebind*: see
   * {@link rebindTier}.
   */
  cols: TerminalAxis.optional(),
  rows: TerminalAxis.optional(),
});
export type BindingSpec = z.infer<typeof BindingSpec>;

/**
 * Rebind cost tiers (design §4.1), cheapest first.
 *
 * - `T0` in-place    — model only, via `Query.setModel()`. No restart, nothing lost.
 * - `T1` native resume — mode, endpoint, MCP set. **Restarts the agent process** and resumes it
 *                        natively; the vendor preserves its own state, so nothing is lost.
 * - `T2` transplant  — vendor change by transcoding the log into the target's native transcript.
 *                      Loses tool-call ids and prompt cache. Not implemented (P3).
 * - `T3` prose handover — narrative summary as the first user turn. Loses turn structure. Not
 *                      implemented (P3).
 */
export const RebindTier = z.enum(["T0", "T1", "T2", "T3"]);
export type RebindTier = z.infer<typeof RebindTier>;

const TIER_ORDER: Record<RebindTier, number> = { T0: 0, T1: 1, T2: 2, T3: 3 };

/** True when `tier` costs at least as much as `limit`. */
export function tierExceeds(tier: RebindTier, limit: RebindTier): boolean {
  return TIER_ORDER[tier] > TIER_ORDER[limit];
}

/** The more expensive of two tiers. */
export function maxTier(a: RebindTier, b: RebindTier): RebindTier {
  return TIER_ORDER[a] >= TIER_ORDER[b] ? a : b;
}

/** The fields a rebind may change. Absent means "leave as it is". */
export const RebindTarget = z.object({
  vendor: Vendor.optional(),
  mode: SessionMode.optional(),
  model: z.string().min(1).optional(),
  /** See {@link BindingSpec.permissionMode}. Priced by {@link rebindTier} at T0. */
  permissionMode: PermissionMode.optional(),
  endpoint: z.string().min(1).optional(),
  mcpServers: z.record(McpServerConfig).optional(),
  /** Terminal size for the resulting binding (§7.3). Only meaningful when it ends up in `pty`. */
  cols: TerminalAxis.optional(),
  rows: TerminalAxis.optional(),
  /**
   * Restart the agent on the binding it already has. Priced **T1** by {@link rebindTier}.
   *
   * Every other field of this target describes a *difference*, and a rebind that describes no
   * difference is priced `null` and does nothing — which leaves "start this process again" with no
   * way to be said. That is the one thing a caller wants when an MCP server failed to connect: the
   * config is re-read and the servers are launched again by the act of starting the CLI, and no
   * vendor exposes a narrower way to reach it (see {@link VENDOR_REQUERIES_MCP}).
   *
   * `false` is not "do not restart" — it is indistinguishable from the field being absent, because
   * the other fields decide the tier on their own. Only `true` adds anything.
   */
  restart: z.boolean().optional(),
});
export type RebindTarget = z.infer<typeof RebindTarget>;

/**
 * The tier a change costs, given whether the live binding can change model in place.
 *
 * `canSetModelInPlace` is not cosmetic: the portability ledger (§1.2) records that T0 **degrades to
 * T1** wherever the in-place mechanism is unavailable — an adapter with no `setModel`, or a future
 * Rust daemon with no stdin control protocol. Computing the tier without it would report `T0` for
 * an operation that in fact restarts the process, which is exactly the silent toggle §4.2 forbids.
 *
 * Pure, exported, and shared by client and daemon so both name the same cost for the same request.
 */
export function rebindTier(
  from: BindingSpec,
  to: RebindTarget,
  canSetModelInPlace: boolean,
  /**
   * The MCP servers the live binding is actually running, when the caller has them.
   *
   * `BindingSpec.mcp` carries only *names*, so name comparison alone reports "unchanged" for a
   * server whose command or credentials were rewritten — a change that plainly needs a restart.
   * When the configs are available they are compared instead; when they are not, a target that
   * names any MCP servers is charged T1 rather than assumed equal, because the expensive answer is
   * the safe one for a rule about not restarting silently.
   */
  fromServers?: Record<string, McpServerConfig>,
): RebindTier | null {
  let tier: RebindTier | null = null;
  const bump = (next: RebindTier): void => {
    tier = tier === null ? next : maxTier(tier, next);
  };
  if (to.vendor !== undefined && to.vendor !== from.vendor) bump("T2");
  if (to.mode !== undefined && to.mode !== from.mode) bump("T1");
  if (to.endpoint !== undefined && to.endpoint !== from.endpoint) bump("T1");
  if (to.mcpServers !== undefined && !sameMcp(from.mcp, to.mcpServers, fromServers)) bump("T1");
  if (to.model !== undefined && to.model !== from.model) bump(canSetModelInPlace ? "T0" : "T1");
  /*
    **T0 unconditionally, and unlike `model` it does not degrade to T1.**

    Not an optimism about adapters — a statement about where the mechanism lives. `ask` and
    `bypass` are CADRE's *own* gate: changing between them changes what
    `crates/cadre-daemon/src/state.rs` does with the next `permission_request` and asks the vendor
    for nothing at all, so there is no in-place capability that could be missing and nothing a
    restart would achieve. `plan` is the vendor's, and the one vendor that has it takes it as a
    control request on the live session (`Session::set_permission_mode`), so it is in-place too.

    Which leaves one case, and it is refused rather than priced: a vendor that has no such mode.
    {@link permissionModeSupported} answers that before a tier is ever computed, because restarting
    a process to reach a mode it does not have would be a restart that changes nothing.
  */
  if (to.permissionMode !== undefined && to.permissionMode !== from.permissionMode) bump("T0");
  // A `session.rebind` that names a different size still restarts, and is still priced as one.
  //
  // **The reason has changed, and the old one is now false.** This used to say that §7.3 made the
  // size a property of the binding, so a viewer could not resize anyone's screen and a deliberate
  // change had to be bought with a restart. `pty.resize` retires that: a terminal follows the pane
  // of whoever may write to it, arbitrated in `cadred` by the same turn lease that arbitrates
  // typing, and costs nothing. What survives is narrower and still true — *this* message tears the
  // process down and starts a new one, so a target that names a size the live binding does not have
  // describes a restart, and the tier has to say so. The cheap path is simply no longer spelled as
  // a rebind.
  //
  // Charged only when the resulting binding is a PTY. An `sdk` binding has no terminal, and
  // restarting an agent because a client volunteered its pane size would be a restart for nothing.
  if ((to.mode ?? from.mode) === "pty" && sizeChanged(from, to)) bump("T1");
  /*
    The one target that is priced for what it *does* rather than for what it changes.

    A restart on the same binding is a restart — the process dies and the conversation resumes on a
    new one — so it costs exactly what every other T1 costs, and `acceptTier` makes the caller say
    so first. Pricing it lower because "nothing changed" would be the silent toggle §4.2 forbids,
    read backwards: the binding is identical afterwards, and the agent was still killed.
  */
  if (to.restart === true) bump("T1");
  return tier;
}

function sizeChanged(from: BindingSpec, to: RebindTarget): boolean {
  if (to.cols !== undefined && to.cols !== from.cols) return true;
  return to.rows !== undefined && to.rows !== from.rows;
}

/** Sorted, deduplicated MCP server names — the `mcp` half of a {@link BindingSpec}. */
export function mcpNames(servers: Record<string, McpServerConfig> | undefined): string[] | undefined {
  if (servers === undefined) return undefined;
  return [...new Set(Object.keys(servers))].sort();
}

function sameMcp(
  names: string[] | undefined,
  target: Record<string, McpServerConfig>,
  fromServers?: Record<string, McpServerConfig>,
): boolean {
  if (fromServers !== undefined) return canonicalMcp(fromServers) === canonicalMcp(target);
  const left = names ?? [];
  const right = [...new Set(Object.keys(target))].sort();
  if (left.length !== right.length || !left.every((name, i) => name === right[i])) return false;
  // Same names, but nothing to compare the configs against: a rewritten command would be invisible.
  // Declare "changed" so the caller is asked to accept a restart it may not need, rather than
  // performing one it did not.
  return left.length === 0;
}

/** Order-independent serialization of an MCP map, so config equality is comparable as a string. */
function canonicalMcp(servers: Record<string, McpServerConfig>): string {
  return JSON.stringify(
    Object.keys(servers).sort().map((name) => [name, sortKeys(servers[name])] as const),
  );
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = sortKeys((value as Record<string, unknown>)[key]);
  }
  return out;
}

/**
 * The environment variable a vendor reads for its API base URL.
 *
 * There is no vendor-neutral mechanism for this — Anthropic's CLI reads `ANTHROPIC_BASE_URL` and
 * Codex reads `OPENAI_BASE_URL` — so `endpoint` is a first-class binding field that materialises
 * into `env` at spawn time rather than something callers are expected to spell per vendor.
 *
 * **`gemini`'s variable is the weakest of the three, and it is named here with that caveat.**
 * `GOOGLE_GEMINI_BASE_URL` is read by the `@google/genai` SDK that Gemini CLI embeds rather than
 * by the CLI itself, and it is honoured only under API-key auth — a cached OAuth session makes the
 * CLI reach Google's own endpoint regardless. So setting a `gemini` endpoint is best-effort: CADRE
 * puts the variable in the child's environment and cannot verify that the child obeyed it. Named
 * anyway rather than dropped, because dropping it silently would be the worse failure — a binding
 * that records an endpoint nothing was ever asked to use.
 */
export function endpointEnv(vendor: Vendor, endpoint: string): Record<string, string> {
  // The variable is the provider descriptor's `endpointEnv` (`providers.ts`).
  return { [PROVIDERS[vendor].endpointEnv]: endpoint };
}

/**
 * An endpoint with its credentials removed, for anything that leaves the daemon.
 *
 * An endpoint is a URL a user typed, and URLs carry secrets in two places: `user:pass@` userinfo and
 * signed query parameters. The binding is flattened onto `SessionSummary`, which is broadcast to
 * every viewer of a shared machine, and into `binding_changed`, which is archived — so the value
 * that reaches those must not be the one handed to the subprocess. The full endpoint stays in the
 * daemon's own env for the agent.
 *
 * A value with no `scheme://` is returned unchanged: it is not CADRE's to reinterpret, and mangling
 * it would make the summary describe something that is not running.
 *
 * Done with string surgery rather than `URL` on purpose — this package declares `lib: ES2022` and
 * is consumed by the browser client as well as the daemon, so it must not depend on a host global.
 */
export function redactEndpoint(endpoint: string): string {
  const schemeEnd = endpoint.indexOf("://");
  if (schemeEnd < 0) return endpoint;
  const authorityStart = schemeEnd + 3;
  const authorityEnd = firstIndexOf(endpoint, ["/", "?", "#"], authorityStart);
  const authority = endpoint.slice(authorityStart, authorityEnd);
  // Userinfo runs to the LAST `@` — a password may legitimately contain one.
  const at = authority.lastIndexOf("@");
  const host = at < 0 ? authority : authority.slice(at + 1);
  // Everything from `?` on: signed URLs carry their credential in the query, and a fragment is
  // never needed to identify an endpoint.
  const tail = endpoint.slice(authorityEnd);
  const query = firstIndexOf(tail, ["?", "#"], 0);
  return `${endpoint.slice(0, authorityStart)}${host}${tail.slice(0, query)}`;
}

function firstIndexOf(value: string, needles: string[], from: number): number {
  let best = value.length;
  for (const needle of needles) {
    const at = value.indexOf(needle, from);
    if (at >= 0 && at < best) best = at;
  }
  return best;
}

/**
 * Emitted into the normalized event log when a binding changes (§4.2).
 *
 * In the log rather than only on the wire because the rule is that a rebind is never silent: it has
 * to survive archival and replay-on-attach, so a reader of an old conversation can still see that
 * the process restarted here, and later (T2/T3) what the switch cost.
 */
/**
 * Who asked for a rebind — **the identity the daemon resolved, never one a client asserted.**
 *
 * A shared machine's transcript is read by several people, so "the model changed" is only half an
 * account: the other half is which of them changed it. This is the same pair
 * {@link ApprovalResolvedData} already carries for the same reason, and it is filled from the same
 * place — the daemon's `ctx.identity`, which over the relay is derived from the relay-stamped
 * `senderUserId` (`RelayFrame`), a field the relay overwrites on every client → machine frame. A
 * client cannot put its own answer here.
 *
 * A separate object rather than two optional fields beside `restarted`, so an actor cannot be half
 * present: an id with no name would render as `u-1`, which tells a reader nothing they can use.
 */
export const RebindActor = z.object({
  userId: UserId,
  name: DisplayName,
});
export type RebindActor = z.infer<typeof RebindActor>;

export const BindingChangedData = z.object({
  conversationId: ConversationId,
  tier: RebindTier,
  from: BindingSpec,
  to: BindingSpec,
  /** True when the agent process was torn down and restarted (every tier above T0). */
  restarted: z.boolean(),
  /** What the tier gave up. Empty for T0/T1, which the vendor's own resume makes lossless. */
  lost: z.array(z.string()).default([]),
  /**
   * Who asked, when the daemon knows — see {@link RebindActor}.
   *
   * **Optional, and absent means unattributed rather than broken.** This event is archived, so every
   * rebind written before the field existed is on disk without it and must still parse; and a rebind
   * whose connection never identified itself (a `direct` context, a local socket that sent no
   * `client.hello`) genuinely has nobody to name. A renderer therefore needs a sentence for the
   * unattributed case and must not invent one — the daemon deliberately does not fall back to
   * `identity_of`'s `anon-<conn>` placeholder here, because "anonymous switched the model" is a
   * worse answer than not saying who.
   */
  by: RebindActor.optional(),
});
export type BindingChangedData = z.infer<typeof BindingChangedData>;
