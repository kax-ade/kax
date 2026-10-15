# Native Plugin Panels

A `panelSection` can publish a structured document for CADRE to render with the same
`SectionGroup`, `Section`, `Row`, and `Overflow` components as its built-in task panel.
This gives plugins the host's typography, icons, theme, language, keyboard controls,
persistent section folds, and five-row overflow. The Git plugin uses this API.

The contribution still declares an `entry` and runs in its existing sandbox. Its frame
becomes a hidden data controller after the first accepted native document; the visible
content is rendered in the host. Other iframe sections continue working as before.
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
