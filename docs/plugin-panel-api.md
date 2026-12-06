# Native Plugin Panels

A `panelSection` can publish a structured document for CADRE to render with the same
`SectionGroup`, `Section`, `Row`, and `Overflow` components as its built-in task panel.
This gives plugins the host's typography, icons, theme, language, keyboard controls,
persistent section folds, and five-row overflow. The Git plugin uses this API.

The contribution still declares an `entry` and runs in its existing sandbox. Its frame
becomes a hidden data controller after the first accepted native document; the visible
content is rendered in the host. Other iframe sections continue working as before, and
auto-size to their content between `64 px` and `600 px` (via the frame loader's height
observer or an explicit `bridge.call("cadre-plugin-bridge.panel.resize", { height })`,
scrolling inside the frame past `600 px`).
No plugin JavaScript, HTML, or CSS executes in the host document.

## Publishing Content

The contract is `@cadre/protocol/plugin-panel`. Plugin authors use
`CadreBridge.renderPanel(document)` and `CadreBridge.onPanelAction(listener)` from
`@cadre/plugin-frame-runtime`:

```ts
const bridge = new CadreBridge({ label: "Changes" });
await bridge.connect();
const unsubscribe = bridge.onPanelAction((id) => {
  if (id === "refresh") void refresh();
  if (id.startsWith("commit:")) {
    void bridge.call("cadre-plugin-bridge.open", { target: id });
  }
});
await bridge.renderPanel({
  version: 1,
  blocks: [{
    kind: "section",
    id: "commits",
    title: "Commits",
    refresh: { id: "refresh", label: "Refresh commits" },
    rows: [{
      id: "commit-one",
      icon: "git-commit",
      text: "Fix the chat layout",
      suffix: [{ text: "abc1234", mono: true }],
      action: { id: "commit:abc1234" },
    }],
  }],
});
window.addEventListener("pagehide", unsubscribe, { once: true });
```

A `group` holds a titled, collapsible list of sections. Each section can contain
lines with metadata, rows, an empty-state message, notes, a refresh control, and a
folded `disclosure` containing another row list. Section and group IDs belong to
the contribution; keep them stable across updates to preserve the reader's folds.
A group with `layout: "flat"` uses one outer fold and quiet subsection headings at the
same left edge. It has no nested section controls, dividers, or inset wrappers. A child
can use `heading: "hidden"` for a summary line; the group's optional `refresh` places
its action alongside the main title. Git uses this flat layout.
Republishing sections with the same IDs preserves their mounted disclosures and overflow
state; removing a section, folding its parent, or rebuilding its controller resets that
temporary expansion. Section folds are persisted. An empty
`blocks` array hides the contributed content, useful when a folder is not a repository.
`renderPanel(null)` withdraws native content and restores the visible HTML frame, allowing
a plugin to fall back after a rejected update or to switch presentation deliberately.

Text is either a plain string or `{ message, values? }`, naming a host translation
key such as `summary.git.branchTitle`. Host messages update with the UI language.
A plugin with its own translated strings can republish them on `bridge.onLocale`.
The schema admits named icons and muted, positive, or negative tones, not arbitrary
classes or inline styles. Full row labels remain available in tooltips.

Lists of work can match the built-in Subagents and Goals sections:

- **Status icons.** `circle`, `circle-check` and `circle-x` are their pending, done and failed marks.
- **Row `emphasis`.** `highlight` is the current step (accented, and announced as the current step),
  `struck` is a finished goal (muted and struck through), and `muted` is a finished item (muted only).
- **Section `badge`.** A short figure beside the title, such as a `2/5` progress count.

Core uses all three.

## Actions And Lifecycle

An `action: { id }` returns an event to that exact live frame over its private port.
It grants no extra permission: any subsequent data or write call passes through the
existing bridge checks and confirmations. Refresh is an ordinary action ID.

An `action: { url }` creates a host-owned external-link gesture. Only absolute HTTP
and HTTPS URLs are accepted, and the host opens one only when the reader clicks its
row. Publishing a document never opens a URL. Git commit and changed-file rows use
action IDs to request their session's existing Review tab through the `open` API.

Native documents are accepted only by a panel-section host. They are validated with
the shared Zod schema and the bridge's existing 64 KiB envelope bound. Documents
cannot choose an identity, host method, executable handler, HTML, or CSS. Frame
teardown withdraws its native content and port; stale frames cannot update a new
session's panel or receive its actions. Folding a native group hides its sections
while retaining its data controller. Collapsing an iframe section still tears down
its frame.

## Opening Things From A Frame

A sandboxed frame has `sandbox="allow-scripts"` and nothing else: no `allow-popups`, so a link
in a frame cannot open a window. It asks the host instead, with three bridge calls.

- **A git diff**: `bridge.call("cadre-plugin-bridge.open", { target })` with `commit:<sha>` or
  `worktree:<path>` opens it in the calling chat's own Review tab. A frame not bound to a chat is
  refused.
- **One of the plugin's own panel views**:
  `bridge.call("cadre-plugin-bridge.open", { contributionId, input })`. The id must be a
  `panelView` in the calling plugin's own manifest; another plugin's view, or a contribution of
  another kind, is refused. The tab is bound to the calling frame's own machine, folder and chat,
  cut down to the view's `scope.max`; a view whose `scope.min` the frame cannot reach is refused
  rather than opening a picker. `input` is an optional opaque string of at most 8,192 characters
  that the host stores with the tab and hands to the view as `input` on its `init` message; it
  never changes where the tab is bound. A second call for the same view at the same place
  re-points the open tab at the new input and reloads its frame. The tab's title is always the
  contribution's own; a `title` in the request is ignored. No confirmation is shown.
- **A web address**: `bridge.call("cadre-plugin-bridge.openExternal", { url })`. Only an absolute
  `http:` or `https:` address without a user name or password is accepted; anything else is
  refused before anything is shown. The host then draws its own dialog naming the plugin and
  showing the exact address, the host first and then the whole URL as the browser will receive it
  (ASCII, so an international host appears in punycode), and opens it in the user's browser only
  when the person picks **Open in browser**. CADRE asks every time: "Allow for this chat" is not
  offered, and **Settings › Let plugins act without asking does not skip it**. A refusal, a
  dismissed dialog or the frame going away all reach the frame as a refused call, and after one of
  them the same plugin's next addresses are refused without a dialog for ten seconds, so a frame
  cannot raise the dialog again in a loop. A host name longer than DNS allows is refused. In a
  browser tab the opened page gets no `window.opener` handle back to CADRE.

A refused call names the rule it broke when the host can say so without repeating anything but
the request, so a plugin author can tell "not my view" from "not a web address".

## Composing Plugins

A plugin can depend on another and extend it, without either reaching into the other's code.

- **`requires`** in a manifest names other plugins by id with a semver range:
  `"requires": { "cadre.git-panel": ">=0.2.0" }`. A plugin whose requirement is missing, turned off,
  out of range or itself blocked is **blocked**: it stays installed and keeps its switch, the Store
  shows why, and the daemon refuses its service calls. Installing a requirement never enables it.
- **`extensionPoint`** declares a point the plugin owns, named under its own id
  (`cadre.git-panel.reviewRequests`), with a contract `version` and a `mode`
  (`collection`, `decoration` or `strategy`). The owner decides layout and merging.
- **`extension`** contributes to another plugin's point: `target` names it, `version` is the semver
  range of the contract it speaks, and `handler` is one **read** method of this package's own
  `service`. A plugin cannot extend its own point, and a handler is never another package's method.

The owner's frame asks the host for contributions with
`CadreBridge.extensions(point, params)`. Only the plugin that owns the point may ask. The host calls
each enabled, unblocked contributor's handler as an ordinary `plugin.call` with the viewer's own
connection — so the daemon's enable, block, scope and role checks all apply, and no plugin borrows
another's authority — and settles each contributor alone as `ready`, `error` or `unavailable` with a
reason. A contribution is limited to 24 KiB and a point to eight contributors. The daemon and the
plugin registry both refuse a package that declares a point outside its namespace or an extension
whose handler is not one of its own service methods.

The Git plugin owns `cadre.git-panel.reviewRequests`; the GitHub and GitLab plugins contribute pull
and merge requests to it. See the design in
[`superpowers/specs/2026-10-13-plugin-composition-and-agent-providers.md`](./superpowers/specs/2026-10-13-plugin-composition-and-agent-providers.md).
