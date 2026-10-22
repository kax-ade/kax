import { z } from "zod";

/**
 * # Open enums: preserve any unknown wire string
 *
 * The rule, stated once so no schema has to restate it: **a decoder must accept a value it
 * does not know, and carry it through unchanged** — in zod, in the generated Rust, and in
 * any peer built from the emitted artifact. An open enum's member list is what a *build*
 * knows, never what the *protocol* permits.
 *
 * ## Why this exists as one mechanism
 *
 * The intent was already in the protocol three times, each spelled differently and each
 * enforced by nothing:
 *
 * - `MODE_REFUSAL_REASONS` (`binding.ts`) — a `readonly string[]` for authors beside a
 *   `z.string()` on the wire, with a comment telling readers to tolerate the rest;
 * - `InjectedSpan.kind` (`events.ts`) — "deliberately a free string rather than an enum";
 * - `SessionErrorData` (`events.ts`) — a *TypeScript interface* rather than a zod schema,
 *   so that narrowing `denied` could not reject an adapter's payload.
 *
 * (`FS_DENIAL_REASONS` in `fs.ts` was a fourth, with the same prose and the same
 * `z.string().min(1)`.) Three spellings of one rule is three chances to get it wrong, and
 * none of them told a *generator* anything: `crates/cadre-protocol/src/generated.rs` saw
 * `{"type": "string"}` and emitted `String`, which happens to tolerate an unknown value but
 * loses the member list a reader needs, while every genuine `z.enum` emitted a closed Rust
 * enum that rejects one.
 *
 * ## Why a `_`-prefix convention is not this
 *
 * The tempting cheap version — "namespace our own extension values with `_`, and treat a
 * `_`-prefixed value as unknown-but-tolerable" — does not achieve forward compatibility on
 * its own, and the reason is structural rather than stylistic. A value *standardised later*
 * need not carry the prefix, and a closed decoder rejects it before any naming convention
 * gets a chance to apply. Prefixing is therefore kept for exactly what it can do: keeping
 * **our own** extension values from colliding with a future standard one. Tolerance is this
 * mechanism's job, and it is enforced by the parser, not by a spelling.
 *
 * ## How it travels
 *
 * The runtime schema is `z.string().min(1)`, which is what makes the tolerance real: an
 * unrecognised value parses, and parses *as itself*. The member list is recorded beside the
 * schema and spliced into both emitted artifacts as `x-open-enum`, so tolerance is explicit
 * **per definition** rather than a global policy nobody can audit — the same shape as the
 * ACP v1 schema's `x-deserialize-default-on-error`, which is where the idea comes from.
 * `crates/cadre-protocol/src/codegen.rs` reads that marker and emits an enum with the known
 * variants plus an `Unknown(String)` that round-trips.
 *
 * Contrast zod's `catch` combinator, which the protocol also uses once
 * (`PathStyleField`): that **degrades** an unreadable value to "the peer did not say". Both
 * are forward-compatible; they differ in what survives. Use `catch` when an unknown value
 * is unusable and the rest of the message must still be acted on; use `openEnum` when the
 * value itself is worth keeping — to render, to log, or to echo back.
 */

/**
 * The TypeScript type of an open enum: the members this build knows, plus any other string.
 *
 * `(string & {})` rather than a bare `string` so an editor still offers the members as
 * completions instead of collapsing the union to `string`.
 */
export type OpenEnum<T extends string> = T | (string & {});

/** Member lists, keyed by the schema instance. A `WeakMap` so a discarded schema is collectable. */
const MEMBERS = new WeakMap<object, readonly string[]>();

/**
 * A string schema that knows `members` and accepts anything else a peer sends.
 *
 * Values must be non-empty: an empty string is not a name, and letting one through would
 * make "the peer sent nothing" indistinguishable from "the peer sent a value we do not know".
 */
export function openEnum<const T extends readonly [string, ...string[]]>(
  members: T,
): z.ZodType<OpenEnum<T[number]>, z.ZodTypeDef, OpenEnum<T[number]>> {
  if (members.length === 0) {
    throw new Error("an open enum needs at least one known member; it is the list a reader renders");
  }
  const duplicate = members.find((value, index) => members.indexOf(value) !== index);
  if (duplicate !== undefined) {
    throw new Error(`open enum has a duplicate member: ${JSON.stringify(duplicate)}`);
  }
  // An empty *member*, not just an empty list. The schema refuses `""` on the wire, so a member
  // spelled that way would be a name no message could ever carry — and the Rust generator would
  // emit a variant nothing can select. Refused at authoring time, where the mistake is.
  if (members.some((value) => value.length === 0)) {
    throw new Error("open enum has an empty member; the schema refuses an empty string on the wire");
  }
  const schema = z.string().min(1);
  MEMBERS.set(schema, [...members]);
  return schema as unknown as z.ZodType<OpenEnum<T[number]>, z.ZodTypeDef, OpenEnum<T[number]>>;
}

/**
 * The members of an open enum, or `undefined` for anything else — including a closed
 * `z.enum`, which is the distinction the emitter and the Rust generator both key on.
 */
export function openEnumMembers(schema: unknown): readonly string[] | undefined {
  return typeof schema === "object" && schema !== null ? MEMBERS.get(schema) : undefined;
}

/**
 * Every open enum the barrel exports, by export name.
 *
 * Hand-maintained and **fenced** (`open-enum.test.ts`) against what the barrel actually
 * carries, so this cannot silently fall behind. It exists to make the set reviewable in one
 * place: opening an enum is a decision about what a peer may send, and a list that has to be
 * reconstructed by grepping is a list nobody reviews.
 */
export const OPEN_ENUM_EXPORTS = [
  // The extension point for questions that are not choices: `text`, `number` and `boolean`
  // become addable without a breaking change, and a client meeting one degrades to
  // "answer in the notes, or skip" rather than discarding the question.
  "AgentQuestionKind",
  "AutomationOrigin",
  "AutomationSource",
  // What a vendor-file edit does and where (#1380). Open so a newer daemon's edit reaches an older
  // Home as an issue it cannot fix from here, rather than a result that fails to parse.
  "ConfigEditAction",
  "ConfigEditTarget",
  // What the environment check found (#1380); an unknown kind reads as "a problem".
  "EnvironmentIssueKind",
  // Why a folder is not offered, or not ticked, on the import page (#1382). Open so a newer
  // daemon's reason reaches an older page as "refused" / "not ticked" rather than as a result
  // that fails to parse and leaves the list unvetted.
  "FolderCaution",
  "FolderRefusal",
  "FsDenialReason",
  "FsNativeAction",
  "GoalStatus",
  "InjectedSpanKind",
  "LoopStatus",
  "McpServerOrigin",
  "McpServerStatus",
  "ModeRefusalReason",
  "ModelHarvestOutcome",
  // Which side of the vendor listed a model in a refresh: its CLI or its provider endpoint. Open
  // because a third source (a gateway catalogue) is likely, and one row must not fail a hello.
  "ModelOrigin",
  "PermissionMode",
  "PermissionWithdrawalCause",
  "PlanEntryPriority",
  "PlanEntryStatus",
  // Why a package could not be read. Open for the reason the roster is repaired per entry: a
  // category is a *label* on a failure, and a closed one would turn a word this build has not
  // heard of into a `MachinePluginBroken` that fails to parse, then a `broken` array, then the
  // whole `machine.plugins.result` -- the defect the tolerant reader exists to undo.
  "PluginUnreadableReason",
  "ProviderAuthMode",
  // What a provider driver is for (Stage 4). Open so a kind a later build adds -- a worker driver,
  // an archive reader -- does not cost an older client the providers row it rides on.
  "ProviderDriverKind",
  // Why a prompt enhancement failed or cannot run (#1001). Open so a newer daemon's reason
  // reaches an older composer as a word it can show.
  "PromptEnhanceErrorCode",
  // A verdict a client renders as a control's enabled state, so a member it does not
  // know must degrade to "no verdict" rather than discard the whole provider row.
  "ProviderProbeState",
  // How a machine finds a vendor's program, and what it concluded about it. Open so a newer
  // daemon's method or verdict reaches an older client as a word it can show rather than as a
  // provider row that fails to parse.
  "ProviderExecutableMethod",
  "ProviderExecutableState",
  "SearchAuthor",
  "SearchHas",
  "SessionActivityState",
  // What started a session. A vendor ships new entry points (a new IDE, a new app) faster than
  // this list grows, and the answer is worth *showing* even when this build cannot name it.
  "SessionSpawnSource",
  "SlashCommandRefusal",
  "SubagentStatus",
  "StopReason",
  "ToolCallStatus",
  "ToolKind",
] as const;
