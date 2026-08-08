# Workbench Views + assistant-ui — Design

**Status:** draft, revised after independent review — **gated on the §11 spike**
**Package:** `@cadre/client`
**Supersedes in part:** `2026-08-06-vscode-services-workbench-design.md` (§2's editor-mode decision, and §11's "views mode is blocked / deferred")
**Companion:** `2026-06-09-workspace-design.md` (dockview, the thing this replaces)

**Revision note:** §3–§13 were rewritten after an independent Codex pass returned fifteen findings, fourteen confirmed. The two structural ones: the phase boundary was in the wrong place (the service override cannot be swapped in a release that still runs dockview), and `file:` URIs cannot distinguish two machines that both have `C:\repo`. §15 records the full triage.

---

## 1. Goal

Stop hand-writing UI that mature libraries already own. Three surfaces move:

| Surface | Today | Target |
|---|---|---|
| File tree | `Explorer.tsx` + `FileTree.tsx`, ours, mounted to the **right** of the sidebar | VS Code's Explorer view, in the **left** sidebar |
| Tabs / layout | `dockview` + `DockController` + `labels.ts` + `DockTab` | VS Code's editor part |
| Agent transcript + composer | `TranscriptView.tsx` + composer in `SessionPanel` | assistant-ui primitives |

Plus the layout corrections that prompted this: settings as a rail icon, "Add project" inside the project switcher, and resizable chat/file sections.

**Non-goal:** becoming an IDE. The CADRE shell — connection state, presence, turn-lock, relay accounts, machine fan-out — is the product. The workbench is a guest.

---

## 2. What the research overturned, and how far it actually goes

The previous spec chose `editor-service-override` and deferred views mode because views mode's parts and any custom view/editor registration would need the **extension host**, blocked under Tauri's custom protocol.

Verified against the *installed* packages, that reasoning is wrong: `registerEditorPane`, `SimpleEditorPane`, `SimpleEditorInput`, `registerCustomView`, `viewRegistry` and `viewContainerRegistry` all live in the **already-installed core** at `@codingame/monaco-vscode-api/service-override/tools/views.d.ts`; `views-service-override/index.js:52` merely re-exports them, and the two `views.d.ts` files differ only in import specifiers. `require.resolve(...)` on that subpath succeeds today. The webview route (`ICustomEditorService`, `IWebviewService`) *is* extension-host territory, so we do not use it. Separately, `extensions-service-override` is already spread inside `initialize` (`services.js:499`) — what was deferred is only the opt-in webworker extension host.

**How far that evidence goes, stated honestly.** Typings and `require.resolve` prove these APIs are *exported and importable*. They do not prove that constructing the parts, the Explorer contributions and their dependent services **succeeds at runtime in a packaged Tauri build** with no extension host. A single delayed constructor reaching a missing service would surface during initialization or first view open — after the migration is largely written. **This is why §11 opens with a throwaway spike, and why this spec's status is "gated" rather than "approved".**

**One correction the other way.** The previous spec asserted the library "states you must not use more than one" UI override. That citation could not be verified — the installed README never mentions views, parts or exclusivity. The effect is real but the mechanism is worse than a documented rule: `initialize` spreads plain objects (`services.js:495-505`), so overlapping service keys **silently last-win, with no error**. `views-service-override` covers all four keys `editor-service-override` registers (`IEditorService`, `IEditorGroupsService`, `ICodeEditorService`, `ITextEditorService`). Spreading both contributes nothing and silently drops one. Treat it as forbidden; document it as a collision, not a vendor rule.

---

## 3. Target architecture

```
index.html / main.tsx  →  <div class="monaco-workbench"> created imperatively   §3.2
                          initialize(overrides, thatElement, configuration)
AppShell (React, rendered INTO slots inside it)
├── ConnectionBar                       ours
├── WorkspaceRail                       ours — section toggles, sign-in, settings
├── ProjectSwitcher                     ours — active project + "Add project"
├── sidebar part    attachPart(Parts.SIDEBAR_PART, slot)
│   └── one view container (§3.3)
│       ├── view "cadre.chats"   registerCustomView → <ChatList/> via portal
│       └── the built-in file explorer view
└── editor part     attachPart(Parts.EDITOR_PART, slot)
    ├── EditorInput "file"     → Monaco
    └── EditorInput "session"  → SessionPanel via portal   §5

src/workbench/
├── services.ts     initialize() once; overrides; workspace roots
├── host.ts         the .monaco-workbench host + part slots        (new)
├── views.ts        registerCustomView + portal hosts              (new)
├── panes.ts        registerEditorPane, SessionEditorInput, serializer (new)
├── fsProvider.ts   IFileSystemProvider over src/fs, authority-scoped (new)
├── theme.ts        unchanged
├── routing.ts      retained
└── registry.ts     DELETED with the cutover (§7)
```

### 3.1 The undocumented DOM/CSS contracts

`createPart` tags parts `part monaco-workbench-part <role>`, but **nothing in the library ever adds `.monaco-workbench`**, and every part stylesheet is scoped under it (`parts/media/compositepart.css:6,10,11,15`, `paneCompositePart.css:6-31`). Every part container must be a descendant of an element **we** class `monaco-workbench`. Getting this wrong renders parts unstyled — a silent visual failure with no error.

That is necessary but not sufficient. The full list of contracts, expanded after review:

- **Definite box.** `layoutPart` reads `parent.offsetWidth/offsetHeight`; a flex child with no resolved size lays out at zero.
- **Continuous relayout.** A one-time size is not enough — window resize, rail toggle, sidebar collapse, pane split and **zero → non-zero transitions** (mounted while hidden) all need a host-level `ResizeObserver` driving `part.layout(...)`. Parts mounted at zero size and never re-laid-out are a known failure shape.
- **Tailwind Preflight.** Our global reset can interfere with workbench styles; the library ships a shadow-DOM mode precisely because of this. We must either isolate or scope the reset, and **prove it by screenshot**, not by reading CSS.
- **Overlay clipping.** Context menus, dialogs, hovers and quick-pick render into overlay containers; a wrapper with `overflow: hidden` clips them. Test menus and dialogs, not just static layout.
- **Codicons, fonts and static assets** must resolve through Tauri's custom protocol under its CSP. This is a **packaged-build** concern that a dev-server screenshot cannot catch.
- The activity-bar export is misspelled **`renderActivitybarPar`** (no trailing `t`). We do not mount it; do not "fix" the import.

### 3.2 Initialization, and who owns the container

`initialize(overrides, container, configuration)` — today `services.ts` passes **one argument**, so the container defaults to `document.body` and the workspace to `UNKNOWN_EMPTY_WINDOW_WORKSPACE`.

The first draft said `main.tsx` (not a component) calls `initialize`, while §3 had **AppShell render** the `.monaco-workbench` element. That is circular: the node does not exist until React commits, and initializing from an effect makes StrictMode double-invoke and editor-creation races into correctness bugs.

Resolved ownership:

1. `main.tsx` creates the `.monaco-workbench` host **imperatively**, before React, containing empty slot elements for each part.
2. `initialize(overrides, host, configuration)` runs against it and must resolve before the first editor is created.
3. React mounts into designated slots and **never owns any descendant VS Code mutates**. Parts are attached to slots imperatively; React renders only into portal hosts we hand out.

This keeps one-initialize-per-page, removes the race, and stops React reconciliation from erasing VS Code-owned DOM.

### 3.3 One container, or chat and files never appear together

A sidebar part shows **one view container at a time**. Two views are simultaneously visible, independently resizable and collapsible **only if registered into the same container**. If `cadre.chats` gets its own container and the file explorer stays in the built-in one, opening one *switches away from* the other — and "chats and file explorer should be able to modify size" silently fails.

Decision: **one CADRE view container holding both views**, with the file explorer view descriptor registered into it. The exact container and view IDs must be read from the installed v36 build during the §11 spike and pinned in the plan — `"explorer"` is *not* a safe guess; the built-in container id and the file view id are distinct.

Acceptance is an assertion, not a screenshot alone: both pane DOM nodes visible simultaneously, each with a non-zero box, and a drag on the sash changing both.

---

## 4. Who owns the rail

VS Code's activity bar is **not** adopted. The rail carries CADRE concerns — sign-in, daemon state, connection — that no VS Code contribution models. It stays ours and drives `IViewsService.openView`/`closeView` instead of local state. Settings becomes a rail icon, replacing the footer button. `WorkspaceSidebar.tsx` and `sidebar-sections.tsx` are deleted at the cutover; the section list becomes view registrations.

---

## 5. Session panels as editor panes

`registerEditorPane(typeId, name, ctor, inputCtors)`, with `SessionEditorInput extends SimpleEditorInput` carrying `sessionId`.

**Do not extend `SimpleEditorPane`** — it wraps the returned element in a `DomScrollableElement` and installs its own `ResizeObserver`, wrong for a transcript that owns its scrolling and wrong twice over once assistant-ui's viewport does. Subclass `InjectedEditorPane` and implement `createEditor` directly.

**Why a portal, stated correctly.** The first draft justified this as "React context does not cross into a VS Code-owned node" — that is backwards. Context *does* cross a `createPortal` boundary, because the portal stays in the React tree while its DOM lands elsewhere. That is precisely the property we want: one React tree, all providers (`AppProvider`, `PlatformProvider`, `LocalDaemonProvider`) intact, DOM inside VS Code's pane. The rejected alternative is a second `createRoot` per pane with providers re-supplied — duplicated wiring and two roots on one zustand store.

**The lifecycle is the hard part, and the first draft only covered creation.** `createEditor` runs **once**, but a pane instance is reused: assigned different inputs, hidden, laid out, cleared, moved between groups, and disposed. The design must specify, and the tests must cover:

- a pane registry keyed by **pane/group identity**, not by `sessionId` alone — the same session can be open in two groups;
- `setInput` retargeting a reused pane to a different session (else it shows stale content);
- `clearInput`, `setEditorVisible`, `layout`, `focus`, `dispose`;
- synchronous unregistration **before** the host node is removed, or portals stay mounted into detached nodes;
- moving a pane to a new host, which recreates portal content — scroll position and subscriptions must survive or be deliberately reset;
- whether a hidden pane keeps its transcript subscription and auto-scroll live.

The same portal-host mechanism serves the custom sidebar view (§3.3), so it is built once.

Dirty state and close-confirm are supplied and better than what we have: `SimpleEditorInput.setDirty()`/`onDidChangeDirty` replace `DockTab`'s dot, and `IEditorCloseHandler.confirm(editors)` replaces a bare `window.confirm` with a batched dialog.

---

## 6. Files: one scheme per machine

### 6.1 URIs must carry machine identity

A single global `file:` overlay with absolute paths **cannot distinguish two machines**. Two sessions on different hosts both rooted at `C:\repo` (or `/workspace`) collapse to the same URI. For a product whose point is driving sessions across many machines, that is a correctness failure: reads route to the wrong host, roots collide, and a remote session can display unrelated local files. "Remote sessions register no provider" is also not meaningful once a provider is installed globally for the page.

**Resources are therefore addressed as `cadre://<machineId>/<path>`**, with the provider routing by authority to the right `FileSystem` seam. The spike (§11) must confirm the Explorer, text-file and working-copy services behave on a non-`file:` scheme — virtual/remote providers are a standard VS Code shape, so this is expected to work, but it is load-bearing enough to prove.

If that proves unworkable, the fallback is **one machine's filesystem per window**, stated as a product constraint — not a silent collision.

### 6.2 The provider contract is not a mechanical wrap

Mapping our `readDir`/`readFile`/`writeFile`/`stat` seam onto `IFileSystemProviderWithFileReadWriteCapability` requires, beyond the obvious `Uint8Array` I/O:

Windows drive-letter and UNC handling, case-sensitivity flags, percent-decoding, separator normalization; refusal of `..` escapes outside a registered root; symlink policy; correct `create`/`overwrite` and recursive-`delete` semantics; translation of our errors into the expected `FileSystemProviderError` codes; rename-overwrite and cross-root behaviour; `mtime`/`ctime`/`size` and capability flags; and **change events for our own writes** (mkdir/delete/rename), or the Explorer will not refresh after its own operations.

`@tauri-apps/plugin-fs` ships no watcher in our current deps, so `watch()` returns a no-op disposable and the tree will not live-update on **external** writes. Stated limitation; a watcher is follow-up work. Own-write events are *not* optional and must be synthesized.

Testing must go through the **real `IFileService`/text-file service**, not only against the fake FS directly — P2's original "headless against the existing fake" would validate none of the above.

### 6.3 Workspace roots

VS Code has **one workspace per page**; we have one root per session. The mapping is a multi-root workspace with one folder per distinct local session root, updated via `IWorkspaceEditingService.updateFolders`. The Explorer re-registers views on `onDidChangeWorkspaceFolders`.

**Visible behaviour changes**: today the tree shows exactly the active session's cwd; a multi-root Explorer shows every open session's root at once. Called out for review to reject (open question 1). Workspace identity must stay **stable**, because moving between empty/single-root/multi-root changes the storage scope that §7 depends on.

---

## 7. What we lose, honestly

| Today | After | Verdict |
|---|---|---|
| `DockController.openFile` placement, incl. "avoid groups holding session panels" | `IEditorService.openEditor` + `IEditorGroupsService`; **the avoid-session-groups rule has no equivalent**, and a user drag can co-locate them anyway | replaced, behaviour differs |
| `labels.ts` JetBrains-style disambiguation | `shortenTabLabels()` — basename + description suffix, not a trailing path segment in the title | different output |
| `DockTab` dirty dot | `EditorInput.isDirty()`/`onDidChangeDirty` | supplied |
| `DockTab` `window.confirm` | `IEditorCloseHandler.confirm()` | supplied, better |
| Back/forward nav history | `IHistoryService` | supplied; **position-granular, ours is panel-granular** |
| Persisted `dockLayout` | editor-part state via `IStorageService`, **which defaults to `InMemoryStorageService`** | **regression** without `storage-service-override` **and** §7.1 |
| `src/workbench/registry.ts` waiter machinery | dead code — VS Code opens editors itself | deleted |

**Not previously listed, and each owns real behaviour** — every row needs an explicit equivalent / changed / removed decision before the old code is deleted:

- active VS Code editor ↔ CADRE active-session sync (which agent receives input);
- the same session open in two groups — input de-duplication;
- transcript scroll and view-state preservation across pane moves;
- save/revert/encoding/write-failure UX for files;
- preview, pinned and sticky editors, and user-dragged placement;
- focus and context-key behaviour while a React pane is active (interacts with `useKeybindings`);
- **what closing a session tab means for the running agent** — closing a tab must not be mistaken for ending a session;
- reopen-closed-editor semantics for session inputs.

### 7.1 Persistence needs a serializer, not just storage

Installing a durable `IStorageService` only preserves what the editor part can **serialize**. `SessionEditorInput` needs a stable `typeId`, a working `matches()`, and a registered editor serializer that can reconstruct it — none of which the first draft mentioned. Without them, file tabs restore and session tabs vanish or come back as unknown editors: partial success that survives a casual restart test.

Required: serializer payload, deserialization behaviour for a session that **no longer exists**, and a restart test covering file tabs, session tabs, multiple groups, active selection, and a dead session. If session tabs are deliberately non-restorable, that is a **regression to list**, not a detail to omit.

---

## 8. assistant-ui for the thread

Scope: **`TranscriptView` and the composer only.** The sidebar chat list stays ours.

Seam is `useExternalStoreRuntime` with `messages`, `convertMessage`, `onNew` (required → `controller.sendInput`), `isRunning` and `isSendDisabled`. Every *omitted* optional field (`onEdit`, `onReload`, `onCancel`, `onDelete`, `setMessages`) turns off the corresponding affordance — omission is the configuration mechanism.

**Conversion is whole-array, not per-message.** `useExternalMessageConverter`'s callback sees one event at a time, which makes orphan-result detection, duplicate-id uniquification and cross-run pairing impossible inside it. The converter takes the whole `SessionEventMsg[]` and returns finished messages; the mount passes those through with an identity `convertMessage`, memoized on the event array. The runtime export is **`unstable_convertExternalMessages`** — the `.d.ts` advertises an unprefixed alias that does not exist at runtime.

**Tool results attach to their call part, not as a separate `{role:"tool"}` message.** `joinExternalMessages` folds a `{role:"tool"}` entry only into a call in the *same contiguous assistant run*, and **silently discards it otherwise** — so a `user_message` arriving between a call and its result (routine in a multi-human session) loses the result entirely. Attaching the result to the call part sidesteps the chunk boundary.

**Duplicate `toolCallId`s silently merge**, dropping one output. That is data loss, not cosmetics: every emitted id must be unique, with the first use keeping the wire id verbatim (it doubles as Claude's approval `requestId`) and repeats suffixed.

**`isRunning` is deliberately not supplied** — a correction to this section, found while building it. `ComposerInput.js:92` in the shipped 0.15.8 reads `if (threadState.isRunning && !hasQueue) return;`, so Enter is a **no-op while the thread is running**. That encodes a chat assumption: a user waits for the assistant. CADRE inverts it — steering a session *mid-turn* is the product — so wiring session status to `isRunning` would disable the composer exactly when it is most wanted. Send-ability is expressed through `isDisabled` instead. This is the clearest instance of the library's model differing from an agent control plane's, and it is worth checking any future adapter field against the same question.

**Approvals do not route through the runtime at all.** The first draft listed `onRespondToToolApproval` among the adapter fields while §8.2 said approvals stay in `PermissionPrompt` — a contradiction that would leave two approval channels and an inline affordance we do not want. The approval adapter and approval parts are **omitted entirely**.

**Message ids.** The fallback id is the **array index**, and `insertBySeq` sorts by `seq`, so a late low-`seq` event shifts every subsequent index and churns ids. `seq` alone is insufficient — it is not unique across sessions, nor across multiple messages converted from one event. Ids are **`${sessionId}:${seq}:${partIndex}`**, with defined behaviour for reconnect/replay (does `seq` reset?) and for a `tool_result` whose `tool_call` never arrived. Conversion is cached in a `WeakMap` keyed on the event object, so `convertMessage` must be `useCallback`-stable.

### 8.1 Mapping

`assistant_text`, `tool_call` and `tool_result` are first-class. `status` and `transcript_line` have no concept and become `data-*` parts. `user_message` author and `approval_resolved` attribution have no concept — multi-human attribution goes in `metadata.custom` with custom components.

**`error` is *not* first-class, contrary to the first draft.** A `MessageStatus` is read only from the **first** output of an assistant run, so an error arriving mid-run is discarded and renders nothing at all. Ours are inline lines, not terminal message states, so `error` is a `data-*` part like the others.

Every `data-*` part is invisible without a renderer, as is `metadata.custom` attribution. The mount must supply a component for each one it emits, or those transcript lines silently render as nothing.

Note the adapters emit `tool_result.data.output` (fixed in `cbc67fd`); any converter must read `output`, and accept both `toolCallId` and `id` on `tool_call`.

### 8.2 Permission prompts stay where they are

assistant-ui models approvals first-class, and `requestId` *is* the tool-use id on Claude — so this is a deliberate refusal, not a limitation. Theirs renders **inline**, attached to its tool call; ours is a **pinned bar** at the bottom of `SessionPanel`, visible regardless of scroll, selecting one prompt by "latest unresolved, else last", with four role-dependent non-interactive variants (ended / read-only mirror / observer / already-resolved-by-name). Inline approval is a nice-to-have; the pinned bar is the product behaviour. `PermissionPrompt` is untouched.

### 8.3 Costs

Headless only — ships no CSS, requires no Tailwind; the pretty `Thread` component is a shadcn-registry copy written against Tailwind **v4** `--color-*` tokens our 3.4 setup does not use, so we write our own components against our tokens. No Radix conflicts. Pulls a **second zustand** (`^5` vs our `^4.5`), ~6 KiB. CSP clean. jsdom gap: `ResizeObserver` in three modules and `matchMedia` in one — but `packages/client/vitest.setup.ts` **already exists and already stubs `ResizeObserver`** (the first draft claimed there was no setup file; that was wrong). Only `matchMedia` may still need adding.

**Testing regression:** `TranscriptView` is a pure `(events) => JSX` rendered bare in tests; every transcript test gains a runtime provider and a stable-callback requirement.

**Maturity:** MIT, 11.5k stars, but **still 0.x after 437 releases**, four releases on 2026-08-06 alone, breaking minors with migration guides, external-store runtime mid-refactor from `legacy-runtime/` to a tap-only core. **Pin `@assistant-ui/react` at exactly `0.15.8`** (and its `@assistant-ui/core` at `0.3.7`) — "pin exactly" without a version is unactionable. Expect a periodic migration tax; open question 4 asks whether that is worth it for ~105 lines we own today.

---

## 9. Bundle budget

Current: **13.55 MiB / 15.5 MiB ceiling**, largest chunk 3.38 / 4.0 MiB — 1.95 MiB headroom. Estimated: views mode **+1.5–2.5 MiB**, assistant-ui **+0.3–0.8 MiB**, landing at **~15.4–16.9 MiB**, which breaches both ceilings.

The first draft said "raise the budget in the same commit". That neutralizes the guard by design and lets a phase pass by moving the goalposts. Instead:

- an **approved maximum delta and startup/memory budget is agreed before implementation**, not derived from whatever the build turns out to be;
- **`manualChunks` splitting and lazy-loading are attempted first**;
- any ceiling raise is an explicit reviewed decision with the measured number, and the measurement is taken on **packaged Tauri assets**, including CSS, fonts and workers — the estimate above covers JS only.

Markdown rendering (`@assistant-ui/react-markdown` → remark/rehype, +150–250 KiB) is out of scope.

---

## 10. Layout corrections

1. The sidebar section labeled "Explorer" is the project/worktree/session tree — renamed **Projects**, since "Explorer" becomes VS Code's file view.
2. Settings becomes a rail icon; the footer button goes.
3. "Add project" moves into the `ProjectSwitcher` dropdown, out of `ExplorerSection`.

Deliberately **not** here, because the migration deletes them: a hand-built splitter with persisted sizes, and relocating our `FileTree` into the sidebar. The first draft shipped both and called them throwaway — that is user-visible layout state we would have to migrate or abandon, plus tests for code already scheduled for deletion. The file tree stays where it is until VS Code's Explorer replaces it.

---

## 11. Phasing

**P0 — runtime spike (throwaway, not merged).** In a packaged Tauri build, with no extension-host worker: initialize with the proposed override map; register one custom view and one custom editor pane; open the built-in Explorer over a real file through a `cadre://` provider; resize, hide/show, dispose, restart. Record the exact override map, the real container/view IDs (§3.3), and every runtime service dependency exercised. **If this fails, the architecture is rejected and the existing editor-mode design stands.** Nothing below starts until it passes.

**P1 — layout corrections (§10).** No new dependencies, nothing thrown away.

**P2 — filesystem provider (§6).** Authority-scoped `cadre://` provider, tested through the real `IFileService` with Windows paths, traversal refusal, rename/delete, and failed writes. No UI change.

**P3 — the cutover (§3, §4, §5, §7).** **One atomic release**, because swapping the override globally replaces `IEditorService`/`IEditorGroupsService`/`ICodeEditorService`/`ITextEditorService` for the whole app: a release where VS Code owns those services while dockview still hosts session panels would open files into one center area and sessions into another. So P3 installs the packages, mounts the parts, registers both views and the session pane, migrates persistence, and **removes dockview** together. Staging code behind a dormant flag is fine; shipping a half-swapped override is not.

**P4 — assistant-ui thread (§8).**

P3 is the highest-risk phase and must be a single reviewable commit so it can be reverted whole.

---

## 12. Testing

The first draft leaned on "reviewed as images", which is a manual practice, not a gate. Screenshots are necessary (the CSS contracts fail silently) but they are not sufficient, and they cannot run in CI as a *judgement*.

- **Automated layout assertions**, not just pixels: non-zero bounding boxes for every part, computed styles proving `.monaco-workbench` scoping resolved, both sidebar panes visible at once, sash drag resizing both.
- **Pin the e2e port per checkout.** `reuseExistingServer` adopts whatever already listens on the port and cannot tell one checkout from another, so a vite server left running by a *worktree* serves its app to this checkout's tests — which then pass or fail against code nobody is editing. This has produced false results here more than once. `playwright.config.ts` reads `CADRE_E2E_PORT`; give each checkout its own.
- **A packaged Tauri smoke test** for CSP, codicons, fonts and worker loading — a dev-server run cannot catch those.
- **Behaviour parity tests before deletion.** The `DockTab`/`labels`/`controller` tests die with P3 by design; their behaviours (dirty indication, close-confirm, disambiguation, history) need equivalent assertions against the VS Code services **first**, or the migration silently drops them. The §7 list becomes that matrix.
- **Restart/persistence tests** per §7.1.
- **One initialize per browser page**, so workbench-touching tests live in Playwright, not vitest workers; pure converter/component tests stay in vitest and must not import modules that initialize VS Code.
- `packages/client` gains its first vitest setup file (ResizeObserver + matchMedia stubs) in P4.

---

## 13. Rollback

P1 and P2 are additive. P3 is not, and a `git revert` is **not** a rollback once state has been written: reverting code does not revert VS Code's editor/workspace storage, the removed zustand `dockLayout`, or a workspace-identity transition. A naive revert can open with no tabs or with layouts it cannot deserialize.

Therefore: version the new storage namespace, **retain the old `dockLayout` for at least one release**, make serializers tolerate unknown versions, and test upgrade → use → downgrade → upgrade. Rollback is a data-compatibility procedure with a tested path, not a Git operation.

---

## 14. Open questions

1. **Multi-root Explorer** (§6.3) shows every open session's root, not just the active one. Accept, or scope to the active session and pay a root swap per switch?
2. **Position-granular history** (§7) is not what `navBack`/`navForward` do today. Accept VS Code's semantics, or keep ours over the editor service?
3. **Bundle ceiling** (§9) — what is the real limit for an offline-first Tauri app, decided as a requirement rather than read off a build?
4. **assistant-ui at 0.x** (§8.3) — is a periodic migration tax acceptable for a transcript we own in ~105 lines today?

---

## 15. Review triage

Fifteen findings from an independent Codex pass. Fourteen confirmed and fixed above:

phase boundary (§11), sidebar container topology (§3.3), initialization circularity (§3.2), pane lifecycle beyond creation (§5), machine identity in URIs (§6.1), editor serializers for restore (§7.1), the filesystem contract (§6.2), further DOM/CSS contracts (§3.1), evidence limits of the static analysis (§2, §11 P0), the missing behaviour seams (§7), tests that would not gate the stated failures (§12), the assistant-ui approval contradiction and id scheme (§8), budget-raising as a decision rather than a fix (§9), and rollback once state is persisted (§13).

**Partially rejected — one sub-claim of the pane-lifecycle finding.** It stated that "React context does not cross into a VS Code-owned node" is inaccurate. That is correct and the first draft had it backwards: context *does* cross a `createPortal` boundary, which is exactly why the portal approach works. The conclusion (use a portal, not a second root) was right for a wrongly-stated reason; §5 now states the reason correctly. The rest of that finding — pane reuse, `setInput`/`clearInput`/`dispose`, one session in two groups — was confirmed and is the largest single addition to this revision.
