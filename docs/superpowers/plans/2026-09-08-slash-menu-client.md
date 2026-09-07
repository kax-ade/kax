# Slash menu, PR2 — client Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The `/` menu opens in the new-chat draft with the machine's real command set, a CADRE
command typed there is executed when the session exists, and `/goal `, `/loop `, `/model ` complete
their arguments.

**Architecture:** Spec §4–§5 of `docs/superpowers/specs/2026-09-08-slash-menu-everywhere-design.md`.
PR1 (#641) shipped the daemon half: `commands.list`, disk-harvested vendor rows, and the handshake
announcement. This PR is client-only. The shared typeahead hook learns that a match may produce rows
of a different type than its items (`<T, R>`) and hands `match` the run it found, so one spec can
answer "which commands" at stage one and "which arguments" at stage two. The draft composer mounts
the same `SlashCommandMenu` the session composer does and dispatches through the same
`parseSlashInput`; what it cannot do until a session exists is parked in the controller beside the
draft's first message.

**Tech Stack:** TypeScript/React, zustand store, vitest + testing-library (unit), Playwright (e2e via
scenarios). `pnpm --filter @cadre/client exec vitest run <files>` — set `CADRE_TEST_BINARY` to the
worktree's `crates/target/debug/cadre.exe` (built from this tree) to skip the cargo build.

---

## File structure

| file | responsibility |
|---|---|
| `packages/client/src/components/transcript/composerTypeahead.ts` | `TypeaheadRun.stage/command`; `useComposerTypeahead<T, R = T>`; `match(query, items, run)` |
| `packages/client/src/components/transcript/slashQuery.ts` | argument stage in `findSlashQuery`; `SlashRow`; `matchSlashRows`; `replaceSlashRow` |
| `packages/client/src/components/transcript/slashCommands.ts` | `ARGUMENT_WORDS` (the static candidates) |
| `packages/client/src/components/transcript/SlashCommandMenu.tsx` | renders argument rows; `models` prop; spec built per models |
| `packages/client/src/store/store.ts` | `draftCommands: Map<string, readonly SlashCommand[]>` + setter |
| `packages/client/src/store/controller.ts` | `listCommands(machineId, vendor, cwd)`; `commands.list.result` ingest; `spawnTo(..., firstIntent)` + `pendingFirstIntents` |
| `packages/client/src/components/draft/DraftPanel.tsx` | composer root attr; menu; `/` dispatch at send |
| `packages/client/src/components/draft/draftCommands.ts` | **new** — `useDraftCommands(machineId, vendor, cwd)` and `draftLocalRefusal` |
| `packages/client/src/i18n/catalogs/{en,zh-CN}/session.ts` | argument-row labels |
| `packages/client/src/scenarios/registry.tsx`, `e2e/slash-menu.spec.ts` | argument and draft scenarios |

---

### Task 1: The typeahead hands its `match` the run, and may return rows of another type

**Files:**
- Modify: `packages/client/src/components/transcript/composerTypeahead.ts`
- Modify: `packages/client/src/components/transcript/InlineMentionMenu.tsx` (type only — `MENTION_SPEC` gains no behaviour)
- Test: existing `inline-mention.test.tsx`, `slash-menu.test.tsx` (must stay green — this task changes types, not behaviour)

- [ ] **Step 1: Extend `TypeaheadRun` and `TypeaheadSpec`**

```ts
export interface TypeaheadRun {
  readonly start: number;
  readonly query: string;
  /**
   * Which part of a two-stage trigger the caret is in. Absent means the only stage there is — the
   * `@` menu has one — and the `/` menu reads `"argument"` to offer a command's arguments instead
   * of its names.
   */
  readonly stage?: "name" | "argument";
  /** The command whose argument is being typed, when `stage` is `"argument"`. */
  readonly command?: string;
}

export interface TypeaheadSpec<T, R = T> {
  find(text: string, caret: number): TypeaheadRun | undefined;
  /**
   * The rows worth offering for `run`, best first. **An empty result closes the menu.** `run` is
   * what `find` returned, so a two-stage trigger can answer differently per stage; a one-stage
   * trigger ignores it.
   */
  match(query: string, items: readonly T[], run: TypeaheadRun): R[];
  replace(text: string, run: TypeaheadRun, caret: number, item: R): TypeaheadEdit | undefined;
  key(item: R): string;
  completeOnSpace?(query: string, items: readonly T[]): R | undefined;
}
```

- [ ] **Step 2: Make the hook generic over `<T, R = T>` and keep the run in state**

Replace `const [query, setQuery] = useState<string | undefined>()` with
`const [run, setRun] = useState<TypeaheadRun | undefined>()`, and:

```ts
  const matches = useMemo(
    () => (run === undefined ? [] : spec.match(run.query, items, run)),
    [run, items, spec],
  );
```

Everywhere `setQuery(undefined)` → `setRun(undefined)`. In `sync`, replace the `setQuery((previous) => …)`
block with:

```ts
      setRun((previous) => {
        // `active` resets only when the run changes — `keyup` re-syncs after the arrow that moved
        // the highlight, and an unconditional reset put it back on the first row.
        if (previous?.query !== found.query || previous?.start !== found.start) setActive(0);
        return found;
      });
```

`matchesRef: useRef<readonly R[]>`, `choose(item: R)`, `Typeahead<R>` return type, `chooseRef`
typed accordingly. `useComposerTypeahead<T, R = T>({ spec: TypeaheadSpec<T, R>; items: readonly T[]; onPick?: (item: R) => void; disabled? }): Typeahead<R>`.

- [ ] **Step 3: Run the two menu suites**

Run: `CADRE_TEST_BINARY=… pnpm --filter @cadre/client exec vitest run src/components/transcript/inline-mention.test.tsx src/components/transcript/slash-menu.test.tsx`
Expected: PASS unchanged (`MENTION_SPEC`'s `match: matchPeople` still type-checks: a two-arg function is assignable to the three-arg signature).

- [ ] **Step 4: Typecheck and commit**

Run: `pnpm --filter @cadre/client typecheck`
```sh
git add packages/client/src/components/transcript/composerTypeahead.ts
git commit -m "refactor(desktop): let a composer typeahead match rows of another type per stage"
```

---

### Task 2: The `/` parser's argument stage

**Files:**
- Modify: `packages/client/src/components/transcript/slashQuery.ts`
- Modify: `packages/client/src/components/transcript/slashCommands.ts` (add `ARGUMENT_WORDS`)
- Test: `packages/client/src/components/transcript/slashQuery.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `slashQuery.test.ts`:

```ts
describe("findSlashQuery, argument stage", () => {
  it("moves to the argument once the name is complete and a space typed", () => {
    expect(findSlashQuery("/goal ", 6)).toEqual({ start: 6, query: "", stage: "argument", command: "goal" });
    expect(findSlashQuery("/goal pa", 8)).toEqual({ start: 6, query: "pa", stage: "argument", command: "goal" });
    expect(findSlashQuery("/model cl", 9)).toEqual({ start: 7, query: "cl", stage: "argument", command: "model" });
  });
  it("names the stage on the name run too", () => {
    expect(findSlashQuery("/go", 3)).toEqual({ start: 0, query: "go", stage: "name", command: undefined });
  });
  it("has its say only on the first argument word", () => {
    expect(findSlashQuery("/goal pause ", 12)).toBeUndefined();
    expect(findSlashQuery("/loop 5m do", 11)).toBeUndefined();
    // Caret back inside the first word is still the first word.
    expect(findSlashQuery("/loop 5m do", 7)).toEqual({ start: 6, query: "5", stage: "argument", command: "loop" });
  });
  it("offers no argument stage for a command that takes none", () => {
    expect(findSlashQuery("/diff x", 7)).toBeUndefined();
    expect(findSlashQuery("/compact x", 10)).toBeUndefined();
  });
});

describe("matchSlashRows", () => {
  const COMMANDS: SlashCommand[] = [{ name: "goal", source: "cadre" }, { name: "model", source: "cadre" }];
  const MODELS = [{ id: "claude-sonnet-5", label: "Sonnet 5" }, { id: "claude-opus-5", label: "Opus 5" }];
  const at = (text: string) => findSlashQuery(text, text.length)!;

  it("offers the command rows on the name stage", () => {
    const rows = matchSlashRows("go", COMMANDS, at("/go"), MODELS);
    expect(rows).toEqual([{ kind: "command", command: COMMANDS[0] }]);
  });
  it("offers goal's status words, prefix first", () => {
    const rows = matchSlashRows("", COMMANDS, at("/goal "), MODELS);
    expect(rows.map((r) => r.kind === "argument" ? r.value : "")).toEqual(["pause", "resume", "clear"]);
    expect(matchSlashRows("re", COMMANDS, at("/goal re"), MODELS).map((r) => r.kind === "argument" && r.value)).toEqual(["resume"]);
  });
  it("offers loop's intervals before its status words", () => {
    const rows = matchSlashRows("", COMMANDS, at("/loop "), MODELS);
    expect(rows.map((r) => r.kind === "argument" && r.value)).toEqual(["5m", "10m", "30m", "1h", "pause", "resume", "clear"]);
  });
  it("offers the roster for /model, with labels, and matches on either", () => {
    const rows = matchSlashRows("", COMMANDS, at("/model "), MODELS);
    expect(rows).toEqual([
      { kind: "argument", value: "claude-sonnet-5", label: "Sonnet 5" },
      { kind: "argument", value: "claude-opus-5", label: "Opus 5" },
    ]);
    expect(matchSlashRows("opus", COMMANDS, at("/model opus"), MODELS).map((r) => r.kind === "argument" && r.value)).toEqual(["claude-opus-5"]);
  });
  it("closes on free text", () => {
    expect(matchSlashRows("ship", COMMANDS, at("/goal ship"), MODELS)).toEqual([]);
  });
});

describe("replaceSlashRow", () => {
  it("swaps the argument word and lands past one space", () => {
    const run = findSlashQuery("/goal pa", 8)!;
    expect(replaceSlashRow("/goal pa", run, 8, { kind: "argument", value: "pause" })).toEqual({ text: "/goal pause ", caret: 12 });
  });
  it("keeps what follows the caret and adds no second space", () => {
    const run = findSlashQuery("/loop 5 do it", 7)!;
    expect(replaceSlashRow("/loop 5 do it", run, 7, { kind: "argument", value: "5m" })).toEqual({ text: "/loop 5m do it", caret: 8 });
  });
  it("still completes a name the way it did", () => {
    const run = findSlashQuery("/go", 3)!;
    expect(replaceSlashRow("/go", run, 3, { kind: "command", command: { name: "goal", source: "cadre" } })).toEqual({ text: "/goal ", caret: 6 });
  });
});
```

Import `matchSlashRows`, `replaceSlashRow` and `type SlashCommand` at the top.

- [ ] **Step 2: Run to verify they fail**

Run: `… vitest run src/components/transcript/slashQuery.test.ts` — expected: compile errors (missing exports), plus the existing `findSlashQuery` cases that `toEqual` a two-field run now fail on `stage` (update those to include `stage: "name", command: undefined` — they are stating the same fact).

- [ ] **Step 3: Implement**

`slashCommands.ts` — after `COMMANDS_WITH_ARGUMENTS`:

```ts
/**
 * The words a command's first argument may be, offered as rows once the name is complete.
 *
 * Static and small on purpose. `goal` takes free text or a status word; `loop` takes a period or a
 * status word (the periods are the ones a person reaches for — the engine accepts any `Ns|Nm|Nh`);
 * `model` is the one whose candidates come from outside, the machine's roster, and it has no entry
 * here. Free text still wins everywhere: a word that matches none of these closes the menu.
 */
export const ARGUMENT_WORDS: Readonly<Record<CommandWithArguments, readonly string[]>> = {
  goal: ["pause", "resume", "clear"],
  loop: ["5m", "10m", "30m", "1h", "pause", "resume", "clear"],
  model: [],
};
```

`slashQuery.ts`:

```ts
import { ARGUMENT_WORDS, COMMANDS_WITH_ARGUMENTS, type CommandWithArguments } from "./slashCommands.js";

/** A row the `/` menu draws: a command by name, or one word a command's argument may be. */
export type SlashRow =
  | { kind: "command"; command: SlashCommand }
  | { kind: "argument"; value: string; label?: string };

/** What `/model` completes to: the machine's roster, id and label. */
export interface ModelChoice { id: string; label: string }

export function findSlashQuery(text: string, caret: number): TypeaheadRun | undefined {
  if (caret <= 0 || caret > text.length) return undefined;
  if (!text.startsWith("/")) return undefined;
  const space = text.search(/\s/u);
  const end = space === -1 ? text.length : space;
  if (caret <= end) return { start: 0, query: text.slice(1, caret), stage: "name", command: undefined };
  /*
    Past the name: the **first argument word**, and only that. `/goal ship it` is free text after
    `ship`, and `/loop 5m do x` is a prompt after `5m` — the menu has had its say. A command with no
    argument grammar has no second stage at all, so `/diff x` closes it as before.
  */
  const name = text.slice(1, end);
  if (!(COMMANDS_WITH_ARGUMENTS as readonly string[]).includes(name)) return undefined;
  const gap = text.slice(end).search(/\S/u);
  const argStart = gap === -1 ? text.length : end + gap;
  if (caret < argStart) return undefined;
  const wordEnd = text.slice(argStart).search(/\s/u);
  const argEnd = wordEnd === -1 ? text.length : argStart + wordEnd;
  if (caret > argEnd) return undefined;
  return { start: argStart, query: text.slice(argStart, caret), stage: "argument", command: name };
}

function rank<T>(query: string, items: readonly T[], text: (item: T) => readonly string[]): T[] {
  const needle = query.toLowerCase();
  if (needle === "") return [...items];
  const prefix: T[] = [];
  const contains: T[] = [];
  for (const item of items) {
    const words = text(item).map((w) => w.toLowerCase());
    if (words.some((w) => w.startsWith(needle))) prefix.push(item);
    else if (words.some((w) => w.includes(needle))) contains.push(item);
  }
  return [...prefix, ...contains];
}

export function matchCommands(query: string, commands: readonly SlashCommand[]): SlashCommand[] {
  return rank(query, commands, (c) => [c.name]);
}

/**
 * The rows for `run`: commands on the name stage, a command's argument words on the argument stage.
 * `/model`'s words are the roster, matched on id or label so `opus` reaches `claude-opus-5`.
 */
export function matchSlashRows(
  query: string,
  commands: readonly SlashCommand[],
  run: TypeaheadRun,
  models: readonly ModelChoice[],
): SlashRow[] {
  if (run.stage !== "argument" || run.command === undefined) {
    return matchCommands(query, commands).map((command) => ({ kind: "command", command }));
  }
  if (run.command === "model") {
    return rank(query, models, (m) => [m.id, m.label]).map((m) => ({ kind: "argument", value: m.id, label: m.label }));
  }
  const words = ARGUMENT_WORDS[run.command as CommandWithArguments] ?? [];
  return rank(query, words, (w) => [w]).map((value) => ({ kind: "argument", value }));
}

/** Choose a row: a command completes the name (`replaceSlashQuery`), an argument swaps the word. */
export function replaceSlashRow(text: string, run: TypeaheadRun, caret: number, row: SlashRow): TypeaheadEdit {
  if (row.kind === "command") return replaceSlashQuery(text, run, caret, row.command.name);
  const before = text.slice(0, run.start);
  const after = text.slice(caret);
  const needsSpace = after === "" || !/^\s/u.test(after);
  const inserted = needsSpace ? `${row.value} ` : row.value;
  return { text: `${before}${inserted}${after}`, caret: before.length + inserted.length };
}
```

Keep `replaceSlashQuery` as it is.

- [ ] **Step 4: Run, then commit**

Run the file; expected: all pass.
```sh
git add packages/client/src/components/transcript/slashQuery.ts packages/client/src/components/transcript/slashQuery.test.ts packages/client/src/components/transcript/slashCommands.ts
git commit -m "feat(desktop): parse a command's first argument as a second / stage"
```

---

### Task 3: The menu draws argument rows

**Files:**
- Modify: `packages/client/src/components/transcript/SlashCommandMenu.tsx`
- Modify: `packages/client/src/i18n/catalogs/en/session.ts`, `zh-CN/session.ts` (under `commands`)
- Modify: `packages/client/src/components/SessionPanel.tsx` (pass `models`)
- Test: `packages/client/src/components/transcript/slash-menu.test.tsx`

- [ ] **Step 1: Failing tests**

`mount` gains `models` (default `[{ id: "claude-sonnet-5", label: "Sonnet 5" }]`) passed to the menu. Add:

```ts
  it("offers goal's words after the name, and Enter completes one", async () => {
    const { box, onSubmit } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/goal ");
    await waitFor(() => expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining("pause")]),
    ));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(box.value).toBe("/goal pause "));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("offers the roster after /model, id and label", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/model ");
    await waitFor(() => expect(screen.getByRole("option").textContent).toContain("claude-sonnet-5"));
    expect(screen.getByRole("option").textContent).toContain("Sonnet 5");
  });

  it("closes on free text after the name", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/goal ship");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });
```

- [ ] **Step 2: Run to verify they fail** (menu ignores the stage today: `/goal ` closes it).

- [ ] **Step 3: Implement**

`SlashCommandMenu`: new prop `models?: readonly ModelChoice[]` (default `[]`). Replace the module-level
`SLASH_SPEC` with a `useMemo` per `models`:

```ts
  const spec = useMemo<TypeaheadSpec<SlashCommand, SlashRow>>(() => ({
    find: findSlashQuery,
    match: (query, items, run) => matchSlashRows(query, items, run, models),
    replace: replaceSlashRow,
    // Unique within one list: names within an advertisement, words within a grammar, ids within a
    // roster — and the two kinds never share a list.
    key: (row) => (row.kind === "command" ? row.command.name : row.value),
  }), [models]);
  const menu = useComposerTypeahead<SlashCommand, SlashRow>({ spec, items: commands, disabled });
```

Update the module header: the spec is no longer module-level because it closes over the roster; the
memo keeps it stable while the roster is.

Rendering: `vendorFrom` is computed over command rows only (`row.kind === "command" && row.command.source === "vendor"`).
An argument row renders `<span class="font-mono">{value}</span>` and, when `label` is set, the label
in the muted small text; no refusal, no description. `key`/`id` use `menu.listId + "-" + spec.key(row)`.
Status text: reuse `pickerAvailable` (count of rows).

`SessionPanel.tsx`: `const advertisedModels = useAvailableModels(session?.machineId ?? "", session?.vendor);`
and pass `models={advertisedModels.map((m) => ({ id: m.id, label: m.label }))}` (memoised).
Check `useAvailableModels`'s import path from `ComposerModelPicker.tsx`.

- [ ] **Step 4: Run the suites, typecheck, commit**

```sh
git add packages/client/src/components/transcript packages/client/src/components/SessionPanel.tsx
git commit -m "feat(desktop): complete a command's argument from the / menu"
```

---

### Task 4: `commands.list` from the client

**Files:**
- Modify: `packages/client/src/store/store.ts` (`draftCommands` slice)
- Modify: `packages/client/src/store/controller.ts` (`listCommands`, ingest)
- Test: `packages/client/src/store/controller.commands.test.ts`

- [ ] **Step 1: Failing test**

```ts
describe("commands.list for a draft", () => {
  it("asks the named machine and resolves with the answer under its request id", async () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    const answer = controller.listCommands("m-1", "claude", "C:/repo");
    const sent = engine.sent.find((c) => c.type === "commands.list") as { requestId: string; machineId: string; cwd: string };
    expect(sent).toMatchObject({ machineId: "m-1", vendor: "claude", cwd: "C:/repo" });
    engine.fire({ type: "commands.list.result", requestId: sent.requestId, vendor: "claude", cwd: "C:/repo", commands: [GOAL, COMPACT] });
    await expect(answer).resolves.toEqual([GOAL, COMPACT]);
  });
  it("ignores an answer to a request it did not make", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    createController(store, engine);
    expect(() => engine.fire({ type: "commands.list.result", requestId: "r-zz", vendor: "claude", cwd: "/x", commands: [] })).not.toThrow();
  });
  it("rejects when nothing is connected", async () => {
    const store = createSessionStore();
    const engine = fakeEngine({ sendReturns: false });   // or however fakeEngine models an unsent command in this file
    const controller = createController(store, engine);
    await expect(controller.listCommands("m-1", "claude", "/x")).rejects.toThrow();
  });
});
```
(Read the file's `fakeEngine` to see how "not sent" is modelled; adapt the third case.)

- [ ] **Step 2: Run to verify they fail** — `listCommands` is not on the controller.

- [ ] **Step 3: Implement**

`controller.ts`: beside `askPlugins`, a generic pending map for this command:

```ts
  const pendingCommandLists = new Map<string, { resolve: (c: SlashCommand[]) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
```

Interface + implementation:

```ts
  /**
   * What a draft's `/` menu may offer on `machineId`, for `vendor` in `cwd` — the same merge a
   * session there would be advertised, read from the machine's disk because no agent is running to
   * be asked. Rejects on timeout or with no connection; the caller falls back to CADRE's own
   * commands, which is what the composer offered before the daemon could answer this at all.
   */
  listCommands(machineId: string, vendor: Vendor, cwd: string): Promise<SlashCommand[]>;
```

```ts
    listCommands(machineId, vendor, cwd) {
      return new Promise<SlashCommand[]>((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => {
          pendingCommandLists.delete(requestId);
          reject(new Error(`commands.list ${machineId} timeout`));
        }, fsTimeoutMs);
        pendingCommandLists.set(requestId, { resolve, reject, timer });
        if (!engine.send({ type: "commands.list", machineId, vendor, cwd, requestId })) {
          pendingCommandLists.delete(requestId);
          clearTimeout(timer);
          reject(new Error(`commands.list ${machineId} was not sent: no connection to this machine`));
        }
      });
    },
```

Ingest, beside the `session.commands` arm:

```ts
    if (event.type === "commands.list.result") {
      const pending = pendingCommandLists.get(event.requestId);
      if (pending !== undefined) {
        pendingCommandLists.delete(event.requestId);
        clearTimeout(pending.timer);
        pending.resolve(event.commands);
      }
    }
```

On disconnect (`returnQueuedDrafts` or the `onStatusChange` disconnected branch), reject and clear
every pending entry — the answer is never coming on this connection.

No store slice: the draft hook (Task 5) holds the answer in component state keyed by
`(machineId, vendor, cwd)`; a store slice would be a third copy of a per-pane fact.

- [ ] **Step 4: Run, typecheck, commit**

```sh
git add packages/client/src/store
git commit -m "feat(desktop): ask a machine what a draft's / menu may offer"
```

---

### Task 5: A draft's command, parked until `created`

**Files:**
- Modify: `packages/client/src/store/controller.ts` (`spawnTo` 6th arg; `pendingFirstIntents`)
- Test: `packages/client/src/store/controller.test.ts` (beside "a draft chat's first message")

- [ ] **Step 1: Failing tests**

```ts
  it("runs a draft's /goal against the session the spawn produced, and sends no text", () => {
    const store = createSessionStore();
    const engine = fakeEngine();
    const controller = createController(store, engine);
    store.getState().setDraft("m-1", { path: "/work", vendor: "claude", model: "default", text: "/goal ship it" });

    controller.spawnTo({ kind: "project", projectId: "p-1" }, "claude", {}, "m-1", undefined, { kind: "goal", objective: "ship it" });
    engine.fire(createdFor(requestIdOf(engine), "app-new"));

    expect(inputs(engine)).toHaveLength(0);
    expect(engine.sent.filter((c) => c.type === "session.goal.set")).toMatchObject([{ sessionId: "app-new", objective: "ship it" }]);
    expect(store.getState().drafts["m-1"]).toBeUndefined();
  });

  it("does not replay a draft's command into an awakened conversation", () => {
    // Same shape as the first-message awakening case in this describe: fire `created` for an id
    // already known, assert no `session.goal.set` and the entry retired.
  });

  it("drops a draft's command on a refused spawn", () => {
    // Same shape as "drops the queued message on a refusal": fire the correlated error, then a
    // `created` for the same requestId must run nothing.
  });
```

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Implement**

```ts
/** What a draft's `/` line asked for, run once the spawn it rode has a session. See `spawnTo`. */
export type FirstIntent =
  | { kind: "goal"; objective: string }
  | { kind: "goalStatus"; status: "active" | "paused" | "cleared" }
  | { kind: "loop"; prompt: string; schedule: LoopSchedule }
  | { kind: "loopStatus"; status: "active" | "paused" | "cleared" };
```

`spawnTo(target, vendor, args, machineId?, firstMessage?, firstIntent?)`. A
`pendingFirstIntents = new Map<string, { intent: FirstIntent; machineId: string | undefined }>()`
registered before the send exactly as `pendingFirstMessages` is, deleted on every path
`pendingFirstMessages` is deleted (grep the four sites: refusal, `spawnUndelivered`, reconnect
clear, unsent). In the `created` branch, after the first-message block:

```ts
      const intent = event.requestId === undefined ? undefined : pendingFirstIntents.get(event.requestId);
      if (intent !== undefined && event.requestId !== undefined) {
        pendingFirstIntents.delete(event.requestId);
        if (!alreadyKnown) {
          runFirstIntent(event.sessionId, intent.intent);
          if (intent.machineId !== undefined) store.getState().discardDraft(intent.machineId);
        }
      }
```

with `runFirstIntent` dispatching to `setGoal` / `setGoalStatus` / `setLoop` / `setLoopStatus`
(the controller's own methods, after `openSession` for the same ordering reason the message has).

- [ ] **Step 4: Run, typecheck, commit**

```sh
git commit -am "feat(desktop): carry a draft's / command to the session its spawn produces"
```

---

### Task 6: The draft composer gets the menu and the dispatch

**Files:**
- Create: `packages/client/src/components/draft/draftCommands.ts`
- Modify: `packages/client/src/components/draft/DraftPanel.tsx`
- Modify: `packages/client/src/components/draft/draftSpawn.ts` (`sendDraft` takes `firstIntent`; `text` may be empty when an intent is set — `draftBlocker`'s `text` check stays: the *typed* text is non-empty)
- Test: `packages/client/src/components/draft/DraftPanel.test.tsx`

- [ ] **Step 1: Failing tests** (stub gains `listCommands: vi.fn(async () => CADRE_SIX)`, `setGoal`… not needed — the intent goes through `spawnTo`)

```ts
describe("the / menu in a draft", () => {
  it("opens on / with what the machine offers, and the vendor's rows follow CADRE's", async () => {
    const listCommands = vi.fn(async () => [...CADRE_SIX, { name: "compact", source: "vendor" as const, description: "Free up context" }]);
    const { } = setup({ controller: stubController({ listCommands }) });
    const user = userEvent.setup();
    await user.click(message());
    await user.type(message(), "/");
    await waitFor(() => expect(screen.getAllByRole("option").length).toBe(7));
    expect(listCommands).toHaveBeenCalledWith("m-1", "claude", "C:/work/cadre");
  });

  it("offers CADRE's own commands when the machine does not answer", async () => {
    setup({ controller: stubController({ listCommands: vi.fn(async () => { throw new Error("timeout"); }) }) });
    const user = userEvent.setup();
    await user.type(message(), "/");
    await waitFor(() => expect(screen.getAllByRole("option").length).toBe(6));
  });

  it("/model <id> sets the draft's model and spawns nothing", async () => {
    const { store, controller } = setup();
    const user = userEvent.setup();
    await user.type(message(), "/model claude-sonnet-5{Enter}");
    await waitFor(() => expect(store.getState().drafts["m-1"]?.model).toBe("claude-sonnet-5"));
    expect(controller.spawnTo).not.toHaveBeenCalled();
    expect(message().value).toBe("");
  });

  it("/goal spawns with no first message and the objective as the first intent", async () => {
    const { controller } = setup();
    const user = userEvent.setup();
    await user.type(message(), "/goal ship it");
    await user.click(send());
    await waitFor(() => expect(controller.spawnTo).toHaveBeenCalled());
    const [, , , , firstMessage, firstIntent] = (controller.spawnTo as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(firstMessage).toBeUndefined();
    expect(firstIntent).toEqual({ kind: "goal", objective: "ship it" });
  });

  it("/diff is refused in a draft, and the line says so", async () => {
    const { controller } = setup();
    const user = userEvent.setup();
    await user.type(message(), "/diff{Enter}");
    expect(await screen.findByText("/diff is not available here.")).toBeDefined();
    expect(controller.spawnTo).not.toHaveBeenCalled();
  });

  it("a vendor command travels as the first message", async () => {
    const { controller } = setup();
    const user = userEvent.setup();
    await user.type(message(), "/compact{Enter}");
    await waitFor(() => expect(controller.spawnTo).toHaveBeenCalled());
    expect((controller.spawnTo as ReturnType<typeof vi.fn>).mock.calls[0]![4]).toBe("/compact");
  });
});
```

Note the draft tests need a `vendor` chosen: read how the existing "delivers the typed text" case gets
one (`choose(user, /provider/i, "claude")` or a seeded draft) and do the same in a small helper.
The `Enter`-to-send path already exists (`onKeyDown`).

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Implement**

`draftCommands.ts`:

```ts
/**
 * What a draft's `/` menu offers, and which of it cannot run before a session exists.
 *
 * The list is the daemon's (`commands.list`) for the draft's machine, vendor and folder — re-asked
 * when any of the three changes — and CADRE's own six when the daemon cannot answer, which is
 * what the composer offered before the command existed. Held in component state rather than the
 * store: it is a fact about one pane's current choice of three things, and a store slice would be
 * a third copy of it.
 */
export function useDraftCommands(controller, machineId, vendor, cwd): readonly SlashCommand[] {
  const [state, setState] = useState<{ key: string; commands: readonly SlashCommand[] }>();
  const key = `${machineId}\u0000${vendor ?? ""}\u0000${cwd ?? ""}`;
  useEffect(() => {
    if (vendor === undefined || cwd === undefined) return;
    let live = true;
    controller.listCommands(machineId, vendor, cwd)
      .then((commands) => { if (live) setState({ key, commands }); })
      .catch(() => { if (live) setState({ key, commands: CADRE_FALLBACK }); });
    return () => { live = false; };
  }, [controller, machineId, vendor, cwd, key]);
  return state?.key === key ? state.commands : CADRE_FALLBACK;
}

/** CADRE's own six, offered while (or because) the daemon has not said. */
export const CADRE_FALLBACK: readonly SlashCommand[] = CADRE_COMMANDS.map((name) => ({ name, source: "cadre" }));

/** Before a session exists there is nothing to diff, review or list. Read by the menu and the send. */
export function draftLocalRefusal(t: TFunction): (name: string) => string | undefined {
  return (name) => (name === "diff" || name === "review" || name === "mcp")
    ? t("session.commands.refusedOnSend", { name })
    : undefined;
}
```

`DraftPanel.tsx`:
- the card `div` gets `data-cadre-composer-root`; wrap the `<textarea>` and the menu so the menu's
  `absolute bottom-full` anchors to the card (the card is `relative`? — add `relative` to the card's
  class if `COMPOSER_CARD` lacks it).
- `const commands = useDraftCommands(controller, machineId, draft?.vendor, folder?.path);`
- `<SlashCommandMenu commands={commands} vendorName={draft?.vendor ?? "claude"} localRefusal={draftLocalRefusal(t)} models={models.map(m => ({ id: m.id, label: m.label }))} disabled={inFlight} />`
  inside the card, before the textarea (mirrors `TranscriptComposer`'s `overlay` placement).
- in `send()`, before `attachments.stage()`:

```ts
    const intent = parseSlashInput(text.trim(), commands);
    if (intent !== undefined) {
      const outcome = draftIntent(intent, { refuse: draftLocalRefusal(t) });
      if (outcome.kind === "model") { setDraft(machineId, { model: outcome.id, text: "" }); setFinished(false); setBusy(false); return; }
      if (outcome.kind === "problem") { setError(outcome.message); setFinished(false); setBusy(false); return; }
      // `outcome.kind === "spawn"`: no first message; the intent rides the spawn.
      await sendDraft({ …, text: undefined, firstIntent: outcome.intent, … });
      return;
    }
```

with `draftIntent(intent, deps)` a pure function in `draftCommands.ts` mapping `SlashIntent` →
`{ kind: "model", id } | { kind: "spawn", intent: FirstIntent } | { kind: "problem", message }`
(`openModelPicker`/`needsArgument`/`tooLong`/`unsupported`/`refused`/`surface` → problem with the
same catalogue keys `SessionPanel.runCommand` uses). Unit-test `draftIntent` in a new
`draftCommands.test.ts` — every arm.

`sendDraft`: `text?: string; firstIntent?: FirstIntent` → `controller.spawnTo(target, vendor, args, machineId, text, firstIntent)`.

- [ ] **Step 4: i18n** — no new keys needed if the argument rows show raw words; if labels are wanted
  for the status words, add `commands.args: { pause: "Pause", resume: "Resume", clear: "Clear" }`
  in both catalogues and pass `label` from `matchSlashRows` — **skip unless a test wants it** (YAGNI).

- [ ] **Step 5: Run DraftPanel + draftCommands tests, typecheck, commit**

```sh
git add packages/client/src/components/draft
git commit -m "feat(desktop): the / menu in a new-chat draft, dispatched when the session exists"
```

---

### Task 7: Scenarios and e2e

**Files:**
- Modify: `packages/client/src/scenarios/registry.tsx` — `composer-slash-menu-argument` (opens with `/goal ` typed) and `draft-slash-menu` (a draft on a machine with a folder, vendor chosen, `/` typed; the scenario stubs `controller.listCommands` via whatever seam the registry uses for controller stubs — read a neighbouring draft scenario)
- Modify: `packages/client/e2e/slash-menu.spec.ts`

- [ ] **Step 1: e2e cases**

```ts
  test("completes an argument and never sends", async ({ page }) => {
    await gotoScenario(page, "composer-slash-menu-argument");
    const field = page.locator(FIELD);
    await expect(page.getByRole("listbox")).toBeVisible();
    await expect(page.getByRole("option").first()).toHaveText(/pause/);
    const turnsBefore = await page.locator("[data-turn]").count();
    await field.press("Enter");
    await expect(field).toHaveValue("/goal pause ");
    expect(await page.locator("[data-turn]").count()).toBe(turnsBefore);
  });

  test("opens in a draft with the machine's commands", async ({ page }) => {
    await gotoScenario(page, "draft-slash-menu");
    await expect(page.getByRole("listbox")).toBeVisible();
    await expect(page.getByRole("option").first()).toHaveText(/\/goal/);
  });
```

- [ ] **Step 2: Run** `pnpm --filter @cadre/client test:e2e -- slash-menu` (start vite on :3100 yourself if the managed server is flaky — see memory), then the whole e2e suite once.

- [ ] **Step 3: Commit**

---

### Task 8: Verification, review, PR

- `pnpm --filter @cadre/client typecheck && CADRE_TEST_BINARY=… pnpm --filter @cadre/client test`
- `pnpm test` for the rest (protocol/transport untouched but run anyway).
- `pnpm --filter @cadre/client screenshots` is optional; the e2e run is the render proof.
- Own review pass; Codex over the diff on stdin; triage; fix; re-run; `gh pr create`; `MERGEABLE`; merge.
