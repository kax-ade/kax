# Settings, by scope — Design Spec

**Date:** 2026-09-06
**Status:** Approved (design)
**Scope:** Reorganise the three settings surfaces a reader meets so each one says whose settings it
is, and rebuild the two pages whose information is unreadable: app settings › Connection, and the
workspace settings page.
**Components touched:** `desktop` only. No `protocol`, `cadred`, `relay` or `cli` change.

---

## 1. What is wrong now

**App settings › Connection is a pile.** One scrolling column holds: a daemon URL, a *person's*
display name, this machine's default name, the running daemon's origin/versions/Stop, the Node
runtime with its three-way resolution and a download button, the relay-only switch, and a
status/transport line. Seven unrelated things under one word, and the word is "Connection" — which
describes at most two of them.

**The workspace page and the sidebar disagree about what a scope is.** Machine settings is a page
with a rail (General, Permissions, Providers › Claude/Codex/Gemini, View). Workspace settings is a
*scrolling* page with four stacked sections. Members — which is a workspace concern — is a
different page, reached from a different nav row. Project settings is a *modal*. Three scopes,
three shapes.

**And one field is dead.** `settings.connection.displayName` writes `state.name`, the identity a
local `client.hello` carries. On a relay the username is what identifies you, so the field is a box
that appears to set your name and does not.

## 2. Decisions

| # | Decision |
|---|----------|
| **D1** | **A scope is a place with a rail.** Machine settings already is; workspace and project settings become one. The app settings modal keeps its rail and gains one nested group. |
| **D2** | **App settings › Connection becomes "This machine", with two children: Engine and Node.js.** Named for whose settings they are, which is what distinguishes them from the workspace and project scopes. *Not* "Machine": a `MachineSettingsPage` already owns that word and a section sharing it would be a second surface with the same name and an overlapping name field. |
| **D3** | **The daemon URL and this machine's name move under the Engine page**, beside the daemon they configure. |
| **D4** | **The display-name field is deleted.** The stored `state.name` stays — `client.hello` still sends it and the `gui-<random6>` default still applies — but nothing edits it, because on a relay the username decides and locally nobody sees it. |
| **D5** | **Node.js is presented as three sources, exactly as Providers presents three auth modes:** System, Custom, Bundled. A radiogroup, each row carrying what it resolved to or why it did not, and the selected one's controls under it. |
| **D6** | **Choosing "Bundled" writes the managed binary's own path.** `cadred` resolves configured → system → managed, so with a system Node present there is otherwise no way to *prefer* the bundled one. Reading it back is symmetrical: a configured path equal to the managed path displays as Bundled. **No protocol change.** |
| **D7** | **The workspace page gets a rail: Workspace and Project**, with Project absent when no project is selected — not disabled, absent, because there is no subject for it. |
| **D8** | **Workspace has three children: General, People, Machines.** The old Connection section folds into General (Connect/Disconnect is a property of the workspace), and Invite folds into People. |
| **D9** | **The Members page and its sidebar nav row are deleted.** People is the one route. The nav drops to Search, Plugin Store, Settings. |
| **D10** | **`ProjectSettingsModal` is deleted.** "Project settings…" in the switcher menu opens this page's Project item, which is what happened to machine settings and for the same reason. |
| **D11** | **No section is gated as a whole**, unchanged from today: every page renders for every member and the *controls* needing `owner`/`admin` are disabled with a title saying so. |

## 3. App settings › This machine

The modal's rail gains one nested group, drawn exactly as Providers is — a non-clickable heading
with indented children, `aria-current="page"` on the child:

```
SETTINGS
  THIS MACHINE
    Engine
    Node.js
  Appearance
  Keybindings
  Account
  About
```

**Engine** carries, in this order: the daemon URL, this machine's name, then `LocalDaemonSettings`
(state, versions, origin, mirror switch, Start/Stop/Restart, Open log folder), then the relay-only
switch and the status/transport line. The two fields come first because they are what a reader
edits; the block below is what the engine reports.

**Node.js** is §4.

`SettingsSection` becomes `"engine" | "node" | "appearance" | "keybindings" | "account" | "about"`.
`"connection"` is the value four call sites pass (`AppShell`'s daemon routes, `GeneralSection`'s
link, the home page's App-settings link, `MachineSettingsPage`'s forwarder), so it is **accepted as
an alias for `"engine"`** rather than a compile error at each: one `normalizeSection` at the door,
and the callers keep meaning "take me to the daemon".

## 4. Node.js — three sources

```
NODE.JS
Which Node.js this machine's daemon runs plugin services with.

In use   v22.14.0 · system · C:\Program Files\nodejs\node.exe

( ) System         Whatever `node` is on this machine's PATH.
                   v22.14.0 — C:\Program Files\nodejs\node.exe
(•) Custom         A Node.js you choose.
                   [ C:\tools\node20\node.exe        ] [Browse…] [Save]
( ) Bundled        Node.js 22.14.0, installed by CADRE into its own folder.
                   Not installed yet.  [Download]
```

- **Every row is always shown**, with its own state under it — the same rule Providers keeps: a
  choice present on one machine and absent on the next reads as a bug, and a row that cannot be
  chosen says *why* rather than disappearing. System with nothing found shows
  `resolution.systemError`; Bundled not yet downloaded offers the Download.
- **A row that cannot supply a runtime is disabled with its reason on the row** — System with no
  `node` on PATH, Bundled before a download.
- **`Browse…` opens `PathPicker` with `select="file"`**, on this machine, which is the file explorer
  the request asked for. It is the component the previewer's empty state already uses; it browses a
  *machine* rather than the host, so it works for a remote machine's page unchanged.
- **The "In use" line stays**, because the selected source and the source in use can differ: a
  custom path that does not run leaves the daemon on system, and saying only which radio is filled
  would be the claim §D10 of the open-box spec forbids.

### 4.1 Which row is selected

Derived, never stored — there is no mode field on the wire and this spec adds none:

| `resolution.configured` | selected |
|---|---|
| absent | **System** |
| present and equal to `resolution.managed.path` | **Bundled** |
| present, anything else | **Custom** |

Writes: System → `writeMachineNode(null)`. Custom → `writeMachineNode(path)`. Bundled →
`writeMachineNode(managed.path)`, after a Download if there is none.

Path comparison is by the daemon's own path style, not the reader's: `usesWindowsPaths` off the
machine row decides whether the compare is case-insensitive, which is the same rule `session-list`
follows and the reason a Windows machine's `C:\...` and `c:\...` are one path.

## 5. The workspace settings page

```
WORKSPACE                      Project absent with none selected (D7)
  General        name, Connect/Disconnect, transport
  People         members, roles, invitations
  Machines       roster, sharing
PROJECT
  General        name, folders, worktrees
```

Same frame as `MachineSettingsPage`: a `w-44` `bg-accent` rail, `aria-current="page"`, the section
in local state seeded from the route and re-seeded on `nonce`. The existing
`WorkspaceSettingsAnchor` values (`general`, `invite`, `connection`, `machines`) are the route's
vocabulary and four callers use them, so they are **mapped** rather than renamed: `invite` lands on
People, `connection` on Workspace › General, and the other two on themselves.

**People** is `MembersPage`'s body with `InviteSection` above it. Members is a roster and inviting
is how the roster grows; two pages for that was the split the request names.

In a **local** context there is no workspace, so the rail shows only Project — and with no project
selected either, the page renders the one sentence that says so. It is reached from the sidebar's
Settings row, which by §D6 of the open-box spec is inert while a local workspace is disconnected
anyway.

## 6. Testing

Each of these must fail before the change:

1. `normalizeSection("connection")` resolves to Engine, so the four existing callers still land on
   the daemon.
2. The app rail draws Engine and Node.js as children of a non-clickable "This machine" heading, and
   marks the open child with `aria-current`.
3. No display-name field anywhere; `state.name` is still what `client.hello` sends.
4. Node.js selects System / Custom / Bundled from `configured` alone, per the table in §4.1 —
   including the managed-path case, and including a case-insensitive Windows compare.
5. Choosing Bundled writes the managed path; choosing System writes `null`; a Download with nothing
   installed precedes the write.
6. A row that cannot supply a runtime is disabled and carries its reason.
7. `Browse…` opens the picker and a chosen file lands in the field without saving by itself.
8. The workspace rail hides Project with none selected and shows it with one.
9. `invite` and `connection` anchors land on People and Workspace › General.
10. The Members nav row is gone and the workspace page's People item carries both the roster and the
    invite form.

Plus screenshots of Engine, Node.js in each of its three selections, People, and the workspace rail
with and without a project.

## 7. What this does not do

- No new relay surface, no new daemon command, no protocol change.
- The machine settings page is untouched. Its Providers rail is the pattern being copied, not
  changed.
- Appearance, Keybindings, Account and About are untouched.
