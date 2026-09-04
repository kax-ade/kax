# Transcript log levels

**Date:** 2026-09-04
**Status:** approved, implementing

## The problem

The chat transcript renders vendor machinery as conversation. The reported symptom was one row —

```
[status] interrupted [Request interrupted by user]
```

— but it is one member of four families, measured over this machine's corpus (496 Claude
transcripts, 1,195 Codex rollouts) by re-implementing the Rust normalizer rules and applying the
client's own filter.

### Family 1 — an injected payload reclassified from a user turn

`crates/cadre-adapter/src/mirror/transcript.rs:99-103`. When a user-turn payload is injection end to
end, it becomes `status { phase: <injection kind>, detail: <the payload verbatim> }`. The payload is
always in `detail`, so **every one of these survives `saysOnlyItsName` by construction**.

| phase | count | renders as |
|---|---|---|
| `task_notification` | 510 | the whole `<task-notification>` block — task id, tool-use id, temp paths |
| `interrupted` | 205 | `[status] interrupted [Request interrupted by user]` |
| `local_command_stdout` | 107 | the `<local-command-stdout>…</local-command-stdout>` tags included |
| `local_command_caveat`, `system_reminder`, `human_side_conversation`, `agents_instructions`, `injected_input` | 0 locally | same shape; the corpus table at `mirror/human_input.rs:13-21` measured 17 / 34 / – / 31 |

### Family 2 — Claude `system` records, phase = the vendor's own subtype

`crates/cadre-adapter/src/claude_tail/normalize.rs:280-296` passes `subtype` through as `phase` and
`content` as `detail`, unfiltered and open-ended.

| phase | count | note |
|---|---|---|
| `away_summary` | 62 | a paragraph of session prose |
| `local_command` | 40 | detail is **raw `<command-name>` markup** — this path never gets the rewrite `human_input.rs:153` applies on the user-turn path |
| `compact_boundary` | 25 | "Conversation compacted" |
| `scheduled_task_fire` | 21 | "Running scheduled task (Aug 30 7:13pm)" |
| `informational` | 4 | proxy / streaming retry notices |

Any subtype a future Claude release adds lands here by name automatically.

### Family 3 — long payloads behind a bare marker

`compact_summary` (25), Codex `compacted` (**599** over 1,195 rollouts,
`codex_tail/normalize.rs:69-72`), `turn/completed` (`codex_app_server/normalize.rs:19-21`, whose
`detail` is the **entire notification params object**), `subagent_start`/`subagent_end`
(`claude_tail/thread.rs:238-248`, detail is a bare agent id), `rewound`, `wire_drift`,
`mcp_config_skipped`, `exited`.

### Family 4 — the mirror image: a marker whose content is silently dropped

The same rows, failing the other way. The emitter put its words in a field `CadreStatusData` never
modelled, so the reader gets a marker and nothing else:

- **pty terminal-died** (`pty/adapter.rs:720`): `{phase:"running", terminal:false, reason:"…stop it
  and rebind"}`. `convert.ts:1082` copies `reason`, but `StatusPart:946` only surfaces it through
  `StructureNotice`, gated on `structured !== undefined`, which this event does not set. Renders
  `[status] running`, warning invisible.
- **`vendor_version`** (`version.rs:237`): vanishes entirely when the version read cleanly; renders
  bare `[status] vendor_version` when it did not, `reason` invisible.
- **ACP `capability` / `approval`** (`cadre-acp/src/adapter.rs:309,533`) and **ACP `mode`**
  (`normalize.rs:93,176`) put their text in `message` / `currentModeId` rather than `detail`, so
  `saysOnlyItsName` returns true and they disappear without trace.
- **`exited`**: `exitCode` and `stderr` are unmodelled, so the end of a session reads `[status]
  exited`.

## Decisions taken

| question | decision |
|---|---|
| ladder | `error > warn > info > debug > trace`, five tiers, standard logger naming |
| default | `info` |
| scope | folds `status`, `error`, `transcript_line`, `unknown`, `permission_request`, `approval_resolved`, `permission_withdrawn`, `binding_changed`. Leaves the plan checklist, thinking block and time divider alone |
| level source | a client-side table, not a wire field |
| row format | `[level] text`, level in the bracket, colour reinforcing it |
| filtered rows | dropped in the converter |

**Why a client-side table and not a wire field.** A phase's severity is a presentation policy, not a
fact about the event: the emitter cannot know whether `away_summary` is `info` or `debug`, and the
phase set is open-ended and vendor-driven. The table also works retroactively on every archive ever
written, because live sessions and decrypted archives both land in `convert.ts`. A wire field would
touch ~30 files across three languages, would still need a client fallback for archives written
before it, and would still stamp a default for the vendor subtypes it cannot classify — so the table
would exist anyway.

## Design

### 1. `packages/client/src/components/transcript/levels.ts` (new)

Owns the whole classification.

```ts
export const LOG_LEVELS = ["error", "warn", "info", "debug", "trace"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export const DEFAULT_LOG_LEVEL: LogLevel = "info";
export function rank(level: LogLevel): number;   // 0 = error
export function isLogLevel(value: unknown): value is LogLevel;
export function levelOf(kind: string, d: Record<string, unknown>): LogLevel;
export function labelFor(phase: string): MessageKey | undefined;
```

`levelOf` keys on kind, then on `phase` for statuses:

| level | phases / kinds |
|---|---|
| `error` | the `error` kind; status `api_error` |
| `warn` | `wire_drift`, `mcp_config_skipped`, `rewound`, `informational`, `structured === false`, `running` carrying a `reason` with no `structured`, `vendor_version` whose `drift` verdict is not the recorded one |
| `info` | `interrupted`, `compacted`, `compact_summary`, `compact_boundary`, `scheduled_task_fire`, `away_summary`, `exited`, `local_command`, `structured === true`; the `binding_changed`, `permission_request`, `approval_resolved`, `permission_withdrawn` kinds |
| `debug` | `init`, `hook_started`, `hook_response`, `thinking_tokens`, `item_completed`, `turn/started`, `thread/started`, `subagent_start`, `subagent_end`, `capability`, `approval`, `mode`, `vendor_version` in-drift |
| `trace` | `task_notification`, `local_command_stdout`, `local_command_caveat`, `system_reminder`, `agents_instructions`, `human_side_conversation`, `injected_input`, `turn/completed`; the `transcript_line` and `unknown` kinds |

**The fallback is `saysOnlyItsName` re-expressed as a level, not deleted.** A phase carrying a
readable detail defaults to `info`; a bare one to `debug`. So a vendor subtype nobody has classified
still surfaces when it has something to say and stays quiet when it does not — the rule that is in
the code today, now expressible on the ladder instead of as a hard-coded suppression.
`KEPT_BARE_PHASES` disappears with it: `exited` and `compact_summary` are `info` and are shown
because of their level, not because of a list. The `RESULT_PHASE` drop stays — an end-of-turn
`result` is a verbatim duplicate of the answer above it, which is not a severity question.

`informational` is `warn` rather than `info` despite the vendor's own word for it: all four observed
occurrences are streaming/proxy failures being retried, which is what a reader needs to see.

### 2. One renderer, and the payload never on the line

Eight renderers in `parts.tsx` — `StatusPart`, `ErrorPart`, `PermissionRequestPart`,
`ApprovalResolvedPart`, `PermissionWithdrawnPart`, `BindingChangedPart`, `TranscriptLinePart`,
`UnknownPart` — collapse into one `LogPart` over one shape:

```ts
export type CadreLogData = {
  level: LogLevel;
  /** Prose when a label exists for the phase, else the vendor's own phase name. */
  text: string;
  /** The full payload, behind a collapsed Disclosure. Absent when `text` is all there is. */
  body?: string;
  /** The wire phase, kept so tests and future renderers can key on the source. */
  phase?: string;
};
```

Two changes against what is on screen today, both deliberate:

- **The payload never goes on the line.** `StatusPart:950` renders any detail under 200 characters
  inline, and that is the mechanism that put the reported text on screen. Only `[level] text` is
  ever on the row; `body` sits behind a collapsed disclosure.
- **Known phases get a translated label** rather than the wire name, the way `BindingChangedPart`
  already does. `interrupted` → "Turn interrupted", `compact_boundary` → "Conversation compacted",
  `wire_drift` → "Vendor reply shape changed". Roughly fifteen labels for the measured phases;
  anything else falls back to the bare phase, which is what a reader wants for a subtype nobody has
  named yet.

So the reported row becomes `[info] Turn interrupted ▸` with the raw marker one click away. The cost
is stated rather than hidden: a short useful detail now needs a click.

Colour: `error` → `text-destructive font-medium`, `warn` → `text-warn`, `info` → the default muted,
`debug`/`trace` → muted at 70% opacity. Every row still goes through `Meta`, so the geometry — small,
muted, centred column, left-justified when it carries prose — is unchanged.

`StructureNotice` folds in as a `warn`/`info` row keeping its prose as `text`: it is reached from a
`status` event, so leaving it outside would put the one row a reader must actually read beyond the
ladder's reach. `ThinkingPart`, `PlanPart` and `TimeDividerPart` are untouched.

### 3. Family 4 closes as a side effect

`body` is where the four silently-dropped payloads land. The converter starts reading fields
`CadreStatusData` never modelled: `reason` (pty terminal-died, `vendor_version`), `message` (ACP
`capability` / `approval`), and `exitCode` / `stderr` (`exited`). This is the actual close-out of
defect #93's siblings, and it follows from having one shape instead of eight.

### 4. The filter lives in the converter

`eventsToMessages(events, sessionId, minLevel)`. `createMessageMemo` adds `minLevel` to its
invalidation key. A row below the level is skipped before it becomes a message — **but it still
consumes an id** (`id()`, the same reservation `thinkingRun` makes at `convert.ts:925`), so changing
the level does not renumber every message and remount the transcript.

Round spans are unaffected: `roundEndStamps` walks the event array, which the file already documents
as having to cover events that render nothing.

Dropping in the converter rather than hiding in the renderer is a performance decision as much as a
structural one — assistant-ui caches on message identity, and `convert.perf.test.ts` already guards
the conversion ratio at 8k events.

### 5. The setting

- `PersistedSettings.logLevel: LogLevel` (`store.ts:826`), `"info"` in `defaultSettings()` (`:903`),
  validated in `parseSettings`: the document is hand-editable, so a value outside `LOG_LEVELS` falls
  back to the default rather than reaching the rank comparison.
- `setLogLevel` on `SessionState`, persisted through the existing path — `~/.cadre/gui/settings` on
  the desktop, `cadre.settings` in a browser tab.
- A select in `AppearanceSettings.tsx`, which already holds `longContext`, theme, locale and fonts.
  With a hint line naming what each tier withholds, because a reader at `info` otherwise cannot tell
  anything was filtered.
- Threaded as a **prop**, not read from the store: `Transcript.tsx` imports no store, deliberately,
  and that is what lets the archive reader mount it without a controller.
  `TranscriptRuntimeProvider` and `ReadOnlyTranscript` gain `logLevel?: LogLevel` defaulting to
  `DEFAULT_LOG_LEVEL`, so existing tests and scenario fixtures keep working unchanged.
  `SessionPanel.tsx:1477` and `ArchivedSessionView.tsx:445` read it from the store and pass it —
  which is also what makes the filter apply to decrypted archives.

## Testing

- `levels.test.ts` — every measured phase pinned to its level, plus both fallback branches.
- `convert.test.ts` — below-level rows absent; ids stable across a level change; round spans
  unchanged by filtering; the existing `saysOnlyItsName` cases rewritten as level cases.
- `Transcript.test.tsx` — one row per level with the right marker and colour; the payload collapsed
  rather than inline; `[status]` present nowhere in the tree.
- `store.config.test.ts` — the setting round-trips through `ConfigStore`; a garbage value falls back.
- A scenario per level in `registry.tsx`, plus screenshots: a GUI change is not done until it has
  been seen to render.
- Falsification: break the rank comparison and watch the filter tests go red before trusting them
  green.

## Out of scope

No per-session override. No `level` field on the wire. No "N hidden" affordance — a filtered row is
simply absent. The plan checklist, thinking block and time divider keep their own renderers.

Two risks, stated rather than buried: a reader at `info` cannot tell rows were withheld (mitigated by
the setting's hint, and `debug` is one click away), and an unclassified new vendor phase carrying no
detail is quiet by default.
