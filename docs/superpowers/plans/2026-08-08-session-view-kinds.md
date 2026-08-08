# Session View Kinds Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the *view kind* part of a session editor's identity, so one session can be open as a transcript tab and a diff tab side by side instead of collapsing into a single tab.

**Architecture:** `SessionEditorInput` currently identifies on `sessionId` alone, so `openSession` reuses any existing input and a second open just focuses the first tab. We add a `kind` discriminant to the input, its `matches()`, its serializer, and its label. All the pure logic — identity, labelling, serialization and the v1→v2 migration — moves to a new standalone module so it is unit-testable; the classes inside `initSessionPanes()` cannot be reached from jsdom because they are defined inside an async body that imports the real VS Code service graph.

Kinds are `chat` and `diff` only. `terminal` is deliberately **not** added: PTY mode does not exist yet (see `docs/superpowers/specs/2026-08-08-provider-switching-and-pty-mode-design.md` §3), and this change builds the exact machinery it will later need.

**Tech Stack:** TypeScript, React 19, `@codingame/monaco-vscode-views-service-override` (VS Code editor part), vitest + jsdom, Playwright.

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/client/src/workbench/sessionEditorInput.ts` | **New.** Pure: the `SessionViewKind` union, identity comparison, tab labelling, and serialize/deserialize including the v1 migration. No VS Code imports, no React. |
| `packages/client/src/workbench/sessionEditorInput.test.ts` | **New.** Unit tests for the above. |
| `packages/client/src/workbench/panes.tsx` | **Modify.** `SessionEditorInput` gains `kind`; `matches`, `getName`, the serializer and `openSession`/`closeSession`/`findInput` delegate to the pure module. |
| `packages/client/src/components/SessionPanel.tsx` | **Modify.** Accepts a `kind` prop that selects the body, replacing the internal `chat`/`diff` toggle state. |
| `packages/client/e2e/workbench.spec.ts` | **Modify.** End-to-end proof that two tabs coexist for one session. |

---

### Task 1: The pure identity/serialization module

**Files:**
- Create: `packages/client/src/workbench/sessionEditorInput.ts`
- Test: `packages/client/src/workbench/sessionEditorInput.test.ts`

- [ ] **Step 1: Write the failing test**

Create `packages/client/src/workbench/sessionEditorInput.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SESSION_VIEW_KIND,
  deserializeSessionEditor,
  sessionEditorLabel,
  sessionEditorMatches,
  serializeSessionEditor,
} from "./sessionEditorInput.js";

describe("session editor identity", () => {
  it("treats the same session and kind as the same editor", () => {
    expect(sessionEditorMatches({ sessionId: "a", kind: "chat" }, { sessionId: "a", kind: "chat" })).toBe(true);
  });

  it("treats different kinds of one session as different editors", () => {
    // The whole point: without this, opening the diff view focuses the chat tab.
    expect(sessionEditorMatches({ sessionId: "a", kind: "chat" }, { sessionId: "a", kind: "diff" })).toBe(false);
  });

  it("treats the same kind of different sessions as different editors", () => {
    expect(sessionEditorMatches({ sessionId: "a", kind: "chat" }, { sessionId: "b", kind: "chat" })).toBe(false);
  });
});

describe("session editor labels", () => {
  it("leaves the chat tab undecorated", () => {
    expect(sessionEditorLabel("build the thing", "chat")).toBe("build the thing");
  });

  it("distinguishes a second tab of the same session", () => {
    // Two identically-labelled tabs for one session are indistinguishable to the user.
    expect(sessionEditorLabel("build the thing", "diff")).toBe("build the thing (diff)");
  });
});

describe("session editor serialization", () => {
  it("round-trips a kind", () => {
    const raw = serializeSessionEditor({ sessionId: "s-1", kind: "diff" });
    expect(deserializeSessionEditor(raw)).toEqual({ sessionId: "s-1", kind: "diff" });
  });

  it("migrates a v1 payload to chat rather than dropping the tab", () => {
    // v1 layouts are already persisted in users' editor parts. Rejecting them
    // would silently delete every restored session tab on upgrade.
    const v1 = JSON.stringify({ v: 1, sessionId: "s-old" });
    expect(deserializeSessionEditor(v1)).toEqual({ sessionId: "s-old", kind: DEFAULT_SESSION_VIEW_KIND });
  });

  it("rejects a payload from a future version rather than guessing", () => {
    expect(deserializeSessionEditor(JSON.stringify({ v: 99, sessionId: "s-1", kind: "chat" }))).toBeUndefined();
  });

  it("rejects an unknown kind rather than rendering an empty pane", () => {
    expect(deserializeSessionEditor(JSON.stringify({ v: 2, sessionId: "s-1", kind: "terminal" }))).toBeUndefined();
  });

  it("rejects a missing session id", () => {
    expect(deserializeSessionEditor(JSON.stringify({ v: 2, kind: "chat" }))).toBeUndefined();
  });

  it("rejects malformed json", () => {
    expect(deserializeSessionEditor("{not json")).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @cadre/client test -- sessionEditorInput`
Expected: FAIL — `Failed to resolve import "./sessionEditorInput.js"`.

- [ ] **Step 3: Write the implementation**

Create `packages/client/src/workbench/sessionEditorInput.ts`:

```ts
/**
 * Identity and persistence for session editor tabs.
 *
 * Split out of `panes.tsx` because everything there is defined inside an async
 * body that imports the VS Code service graph, which a jsdom unit test cannot
 * load. These functions are pure, so the rules that decide whether two tabs are
 * "the same editor" - the rules a user notices when they break - are testable.
 */

/**
 * `terminal` is intentionally absent: PTY mode does not exist yet. Adding a
 * member here is the whole cost of introducing it later.
 */
export type SessionViewKind = "chat" | "diff";

const KINDS: readonly SessionViewKind[] = ["chat", "diff"];

export const DEFAULT_SESSION_VIEW_KIND: SessionViewKind = "chat";

export interface SessionEditorRef {
  sessionId: string;
  kind: SessionViewKind;
}

/** Serializer payload version. v1 had no `kind` and is migrated, not rejected. */
const SERIALIZED_VERSION = 2;

export function isSessionViewKind(value: unknown): value is SessionViewKind {
  return typeof value === "string" && (KINDS as readonly string[]).includes(value);
}

/**
 * Editor identity. The editor part de-duplicates tabs with this, so including
 * `kind` is what allows a transcript and a diff of one session to coexist.
 */
export function sessionEditorMatches(a: SessionEditorRef, b: SessionEditorRef): boolean {
  return a.sessionId === b.sessionId && a.kind === b.kind;
}

/**
 * Tab title. The chat tab is undecorated so the common case reads normally;
 * any other kind is suffixed, because two tabs of one session that render
 * identical labels cannot be told apart.
 */
export function sessionEditorLabel(base: string, kind: SessionViewKind): string {
  return kind === DEFAULT_SESSION_VIEW_KIND ? base : `${base} (${kind})`;
}

export function serializeSessionEditor(ref: SessionEditorRef): string {
  return JSON.stringify({ v: SERIALIZED_VERSION, sessionId: ref.sessionId, kind: ref.kind });
}

/**
 * Returns `undefined` for anything it cannot read exactly, which makes the
 * editor part drop that one tab rather than restore a broken pane.
 */
export function deserializeSessionEditor(raw: string): SessionEditorRef | undefined {
  let payload: { v?: unknown; sessionId?: unknown; kind?: unknown };
  try {
    payload = JSON.parse(raw) as typeof payload;
  } catch {
    return undefined;
  }
  if (typeof payload.sessionId !== "string" || !payload.sessionId) return undefined;

  // v1 predates kinds; every such tab was a transcript.
  if (payload.v === 1) return { sessionId: payload.sessionId, kind: DEFAULT_SESSION_VIEW_KIND };
  if (payload.v !== SERIALIZED_VERSION) return undefined;
  if (!isSessionViewKind(payload.kind)) return undefined;
  return { sessionId: payload.sessionId, kind: payload.kind };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @cadre/client test -- sessionEditorInput`
Expected: PASS, 10 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/workbench/sessionEditorInput.ts packages/client/src/workbench/sessionEditorInput.test.ts
git commit -m "feat(desktop): add session editor view kinds with a v1 migration"
```

---

### Task 2: Give `SessionEditorInput` a kind

**Files:**
- Modify: `packages/client/src/workbench/panes.tsx`

- [ ] **Step 1: Import the pure module and widen the injected label source**

In `packages/client/src/workbench/panes.tsx`, add to the imports after line 53:

```ts
import {
  DEFAULT_SESSION_VIEW_KIND,
  deserializeSessionEditor,
  sessionEditorLabel,
  sessionEditorMatches,
  serializeSessionEditor,
  type SessionViewKind,
} from "./sessionEditorInput.js";
```

Delete the now-duplicated `SERIALIZED_VERSION` constant and the `SerializedSessionEditor` interface (lines 58-64) — they live in the new module.

- [ ] **Step 2: Carry the kind on the input**

Replace `SessionInputLike` (lines 92-97) with:

```ts
export interface SessionInputLike extends Disposable {
  readonly sessionId: string;
  readonly kind: SessionViewKind;
  isDirty(): boolean;
  setDirty(dirty: boolean): void;
  refreshLabel(): void;
}
```

Replace the `PaneEntry` interface (lines 99-102) with:

```ts
interface PaneEntry {
  sessionId: string;
  kind: SessionViewKind;
  portal: PortalHandle;
}
```

Change `body` (lines 119-121) to pass the kind through:

```ts
function body(sessionId: string, kind: SessionViewKind): ReactNode {
  return <SessionPanel sessionId={sessionId} kind={kind} />;
}
```

- [ ] **Step 3: Update the input class**

In `SessionEditorInput` (lines 180-221), change the constructor signature and the three identity/label members:

```ts
constructor(
  readonly sessionId: string,
  readonly kind: SessionViewKind = DEFAULT_SESSION_VIEW_KIND,
) {
  super(undefined);
  this.closeHandler = {
    showConfirm: () => this.isDirty(),
    confirm: async () => {
      confirmations.push(this.sessionId);
      return ConfirmResult.DONT_SAVE;
    },
  };
  this.setName(this.composeName());
}

private composeName(): string {
  return sessionEditorLabel(labelSource(this.sessionId) ?? this.sessionId, this.kind);
}

override getName(): string {
  return this.composeName();
}

refreshLabel(): void {
  this.setName(this.composeName());
}

override matches(other: unknown): boolean {
  if (other === this) return true;
  return (
    other instanceof SessionEditorInput &&
    sessionEditorMatches({ sessionId: this.sessionId, kind: this.kind }, { sessionId: other.sessionId, kind: other.kind })
  );
}
```

- [ ] **Step 4: Update the pane to render the right body**

In `SessionEditorPane.setInput` (lines 245-265), replace the body after `await super.setInput(...)`:

```ts
await super.setInput(input, options, context, token);
const typed = input as SessionEditorInput;
const sessionId = typed.sessionId;
const kind = typed.kind;
const host = this.host;
if (!host) return;
host.setAttribute("data-session-id", sessionId);
host.setAttribute("data-session-kind", kind);
const entry = panes.get(this);
if (entry) {
  // Reuse: retarget the existing portal instead of remounting, so the pane
  // cannot keep showing the previous session or the previous kind.
  entry.sessionId = sessionId;
  entry.kind = kind;
  entry.portal.update(body(sessionId, kind));
} else {
  panes.set(this, { sessionId, kind, portal: addPortal(host, body(sessionId, kind)) });
}
```

In `clearInput` (lines 267-271), also drop the new attribute:

```ts
override clearInput(): void {
  this.unmount();
  this.host?.removeAttribute("data-session-id");
  this.host?.removeAttribute("data-session-kind");
  super.clearInput();
}
```

- [ ] **Step 5: Update the serializer to delegate**

Replace the serializer class body (lines 313-341) with:

```ts
class {
  canSerialize(): boolean {
    return true;
  }
  serialize(editor: unknown): string | undefined {
    const input = editor as SessionEditorInput;
    if (!input.sessionId) return undefined;
    return serializeSessionEditor({ sessionId: input.sessionId, kind: input.kind });
  }
  deserialize(_instantiationService: unknown, raw: string) {
    const ref = deserializeSessionEditor(raw);
    if (!ref) return undefined;
    return track(new SessionEditorInput(ref.sessionId, ref.kind));
  }
}
```

- [ ] **Step 6: Make the API kind-aware**

Replace `findInput` (lines 389-396) and the returned API's `openSession` / `closeSession` (lines 398-411):

```ts
function findInput(sessionId: string, kind: SessionViewKind): SessionEditorInput | undefined {
  for (const group of groupsService.groups) {
    for (const editor of group.editors) {
      if (editor instanceof SessionEditorInput && editor.sessionId === sessionId && editor.kind === kind) return editor;
    }
  }
  return undefined;
}
```

```ts
async openSession(sessionId, kind = DEFAULT_SESSION_VIEW_KIND) {
  await whenEditorPartVisible();
  const existing = findInput(sessionId, kind);
  await editorService.openEditor(existing ?? track(new SessionEditorInput(sessionId, kind)), { pinned: true });
},
/** Closes every kind for this session; the agent keeps running either way. */
async closeSession(sessionId) {
  for (const group of groupsService.groups) {
    const matching = group.editors.filter(
      (editor) => editor instanceof SessionEditorInput && editor.sessionId === sessionId,
    );
    if (matching.length > 0) await group.closeEditors(matching);
  }
},
```

Update the `SessionPaneApi` interface (line 128) and the `INERT` stub (line 142) to match:

```ts
openSession(sessionId: string, kind?: SessionViewKind): Promise<void>;
```

```ts
openSession: async () => {},
```

Update `setSessionDirty` / `isSessionDirty` (lines 422-427) to target the chat tab, which is the one that can be dirty:

```ts
setSessionDirty(sessionId, dirty) {
  findInput(sessionId, DEFAULT_SESSION_VIEW_KIND)?.setDirty(dirty);
},
isSessionDirty(sessionId) {
  return findInput(sessionId, DEFAULT_SESSION_VIEW_KIND)?.isDirty() ?? false;
},
```

Widen the module-level helper (lines 437-440):

```ts
/** Open (or focus) a session tab of the given kind. Resolves once the editor is open. */
export async function openSessionEditor(
  sessionId: string,
  kind: SessionViewKind = DEFAULT_SESSION_VIEW_KIND,
): Promise<void> {
  await (await initSessionPanes()).openSession(sessionId, kind);
}
```

- [ ] **Step 7: Verify types and existing tests still pass**

Run: `pnpm --filter @cadre/client typecheck`
Expected: no errors.

Run: `pnpm --filter @cadre/client test`
Expected: PASS. `mountedSessionPanes()` still returns session ids, so existing assertions are unaffected.

- [ ] **Step 8: Commit**

```bash
git add packages/client/src/workbench/panes.tsx
git commit -m "feat(desktop): key session editors by view kind as well as session"
```

---

### Task 3: Render the body the kind asks for

**Files:**
- Modify: `packages/client/src/components/SessionPanel.tsx:12`, `:31-32`, and the body/toggle region

- [ ] **Step 1: Accept the kind as a prop**

Replace the signature at line 12:

```tsx
export function SessionPanel({
  sessionId,
  kind = "chat",
}: {
  sessionId: string;
  kind?: SessionViewKind;
}) {
```

Add the import at the top of the file:

```ts
import type { SessionViewKind } from "../workbench/sessionEditorInput.js";
```

- [ ] **Step 2: Drive the body from the prop instead of local state**

Replace lines 31-32:

```ts
const canDiff = !!(session?.worktreeId && project?.vcs.capabilities.fileStatus);
// The kind is the tab's identity now, so it is a prop rather than local state.
// A diff tab for a session that lost its worktree falls back to the transcript
// rather than rendering an empty pane.
const mode: "chat" | "diff" = kind === "diff" && canDiff ? "diff" : "chat";
```

Then delete the `useEffect` at lines 77-79 that forced `mode` back to `chat` when `canDiff` dropped — the expression above already handles it — and remove `useState` from the React import at line 1 if nothing else in the file uses it.

- [ ] **Step 3: Turn the toggle into an open-as-tab action**

Replace the chat/diff toggle strip (the `canDiff ? (...) : null` block at lines 100-110) with a single button that opens the diff as its own tab. Keep the surrounding markup's existing classes so the strip keeps its current height and type scale:

```tsx
{canDiff && kind === "chat" ? (
  <div className="flex gap-1 border-b border-border px-3 py-0.5 text-[10px]">
    <button type="button" className="rounded px-2 hover:bg-accent" onClick={() => void openSessionEditor(sessionId, "diff")}>
      Open diff
    </button>
  </div>
) : null}
```

`cn` may become unused once the toggle's conditional classes are gone — remove the import at line 9 if so, since the build treats unused imports as errors.

Add the import:

```ts
import { openSessionEditor } from "../workbench/panes.js";
```

- [ ] **Step 4: Verify**

Run: `pnpm --filter @cadre/client typecheck`
Expected: no errors.

Run: `pnpm --filter @cadre/client test`
Expected: PASS. If a test asserted on the old two-button toggle, update it to assert the "Open diff" button.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/SessionPanel.tsx
git commit -m "feat(desktop): render a session pane according to its view kind"
```

---

### Task 4: Stop the active-session effect from stealing focus back

**Files:**
- Modify: `packages/client/src/components/AppShell.tsx:88-90`

**Why this task exists.** `openSessionEditor` has exactly one caller — the effect at `AppShell.tsx:88-90` — and there is a feedback loop around it. Opening the diff tab makes it the active editor, which fires `onDidChangeActiveSession` (`AppShell.tsx:92-105`) → `controller.openSession(sessionId)` → `setActiveSession` → this effect → `openSessionEditor(activeId)` **with the default `chat` kind**, which focuses the chat tab. Without this guard the diff tab opens and instantly loses focus, which reads as the button being broken.

- [ ] **Step 1: Write the failing test**

Add to `packages/client/src/App.test.tsx` (or the nearest AppShell test file), following its existing render helpers:

```tsx
it("does not reopen the chat tab when a session is already showing", async () => {
  const opened: Array<[string, string | undefined]> = [];
  vi.mocked(openSessionEditor).mockImplementation(async (id, kind) => {
    opened.push([id, kind]);
  });
  vi.mocked(activeSessionEditorId).mockReturnValue("s-1");

  renderApp({ activeSessionId: "s-1" });

  // The editor part already shows s-1 (as a diff tab). Reopening would focus the
  // chat tab and steal focus from the tab the user just opened.
  await waitFor(() => expect(opened).toEqual([]));
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm --filter @cadre/client test -- App`
Expected: FAIL — the effect calls `openSessionEditor` unconditionally.

- [ ] **Step 3: Export the current-session probe from `panes.tsx`**

The API already tracks this internally; expose it at module scope next to `openSessionEditor`:

```ts
/** The session shown by the active editor, whatever kind of tab it is. */
export async function activeSessionEditorId(): Promise<string | undefined> {
  return (await initSessionPanes()).activeSessionId();
}
```

- [ ] **Step 4: Guard the effect**

Replace `AppShell.tsx:88-90`:

```ts
useEffect(() => {
  if (!activeId) return;
  let cancelled = false;
  void (async () => {
    // Any kind of tab for this session counts as "already open". Without this,
    // opening a diff tab loops back through onDidChangeActiveSession and
    // focuses the chat tab instead.
    if ((await activeSessionEditorId()) === activeId) return;
    if (!cancelled) await openSessionEditor(activeId);
  })();
  return () => {
    cancelled = true;
  };
}, [activeId]);
```

Update the import at the top of `AppShell.tsx` to include `activeSessionEditorId`.

- [ ] **Step 5: Run the tests**

Run: `pnpm --filter @cadre/client test`
Expected: PASS, including the existing "active session opens a tab" test — a session with no tab still opens one, because `activeSessionEditorId()` returns `undefined` then.

- [ ] **Step 6: Commit**

```bash
git add packages/client/src/components/AppShell.tsx packages/client/src/workbench/panes.tsx packages/client/src/App.test.tsx
git commit -m "fix(desktop): keep the active-session effect from stealing tab focus"
```

---

### Task 5: Prove two tabs coexist, end to end

**Files:**
- Modify: `packages/client/e2e/workbench.spec.ts`

- [ ] **Step 1: Add the failing e2e test**

Append to `packages/client/e2e/workbench.spec.ts`, using this file's existing `gotoScenario` helper from `./_ready`:

```ts
test("a session can be open as a transcript and a diff at the same time", async ({ page }) => {
  await gotoScenario(page, "workbench");

  // The chat tab opens first; the diff tab is opened from inside it.
  const panes = page.locator("[data-cadre-session-pane]");
  await expect(panes).toHaveCount(1);

  await page.getByRole("button", { name: "Open diff" }).click();

  // Two panes, same session, different kinds - this is the regression that
  // matters: before view kinds, the second open focused the first tab.
  await expect(panes).toHaveCount(2);
  await expect(page.locator('[data-session-kind="chat"]')).toHaveCount(1);
  await expect(page.locator('[data-session-kind="diff"]')).toHaveCount(1);

  const ids = await page.locator("[data-session-id]").evaluateAll((els) =>
    [...new Set(els.map((el) => el.getAttribute("data-session-id")))],
  );
  expect(ids).toHaveLength(1);
});
```

Note: `gotoScenario` is already imported at the top of this file (`import { gotoScenario } from "./_ready"`).

- [ ] **Step 2: Run it to verify it fails before Task 2/3 are in place, and passes after**

Start the scenarios server yourself rather than relying on Playwright's managed `webServer`, which dies mid-run:

```bash
pnpm --filter @cadre/client scenarios &
pnpm --filter @cadre/client exec playwright test e2e/workbench.spec.ts
```

Expected: PASS with Tasks 1-3 applied.

- [ ] **Step 3: Commit**

```bash
git add packages/client/e2e/workbench.spec.ts
git commit -m "test(desktop): cover a session open as both transcript and diff"
```

---

## Verification

- [ ] `pnpm --filter @cadre/client typecheck` — clean
- [ ] `pnpm --filter @cadre/client test` — all pass
- [ ] `pnpm --filter @cadre/client test:e2e` — all pass
- [ ] `pnpm --filter @cadre/client screenshots`, then read the PNGs and confirm two tabs for one session actually render (per CLAUDE.md: see the change render before claiming it works)

## Out of scope

- `terminal` as a kind — blocked on PTY mode (spec §3).
- The conversation/binding split (spec §2) — daemon-side, and `packages/adapter/src/claude/adapter.ts` is being edited concurrently on `main`.
