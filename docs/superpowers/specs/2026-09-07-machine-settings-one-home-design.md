# Machine settings have one home — Design Spec

**Date:** 2026-09-07
**Status:** approved (design)
**Components touched:** `desktop` only. No `protocol`, `cadred`, `relay` or `cli` change.
**Amends:** `2026-09-06-settings-scopes-redesign.md` §3 (the contents of *This machine*). Its
other decisions stand.

---

## 1. What is wrong now

The question that started this was "provider settings and Node.js settings are in two places
(app config and machine config), with duplicates — which one should own them?" The code says
the premise is half right.

**Storage is already in one place.** Both are daemon configuration, edited through `machine.*`
commands that work over the local socket and, role-gated, over a relay:

| setting | stored | command |
|---|---|---|
| Providers (mode, profiles, tokens) | daemon `~/.cadre/providers.json` | `machine.providers.read/write` |
| Node.js path | daemon `~/.cadre/config.json` → `node.path` | `machine.node.read/write/install` |
| Default machine name | daemon `config.json` → `machine.name` | `machine.name.read/write` |

The GUI's own store (`~/.cadre/gui/settings.json`) holds none of them. Nothing needs to move on
disk and nothing new goes on the wire.

**The duplication is in the UI.** One setting has two homes, chosen by *which box*:

- **Node.js** — this box: App Settings › This machine › Node.js
  (`SettingsModal.tsx:195`). A remote box: Machine Settings › General
  (`MachineSettingsPage.tsx:241`), behind `machineId !== localMachineId`.
- **Default machine name** — this box: `DefaultMachineName` inside `EngineSettings`. Any box:
  a *read-only* copy on `GeneralSection` with a button that opens the app dialog — for this box
  only, because the button would otherwise edit the wrong machine.
- **Providers** — Machine Settings only. One home already; it is the pattern.

The split has a history rather than a reason. Machine Settings used to be unreachable in local
mode (a machine row needed a session), so the app dialog was the only door to this box's daemon.
#615 gave the local machine a permanent row, and the reason is gone. What the split leaves
behind is `useLocalMachineId()` — a heuristic with a documented failure direction
(`localMachine.ts:19-26`) — consulted by three components to decide *which of two homes* to show.

## 2. The rule

**A setting's home is decided by who stores it, and every machine setting has exactly one
implementation.**

- **The daemon stores it** → it is a *machine setting*. It is rendered by one section component
  taking a `machineId`, edited through its `machine.*` command, and reachable through two doors:
  the Machine Settings page for *every* machine, and App Settings › **This machine** for the box
  the app is running on. Same component, same command, two doors.
- **The GUI stores it**, or it controls the app's own child process → it is an *app setting*
  and appears only in App Settings. Today: theme, keybindings, locale, layout, account, the
  daemon URL, and the Engine page's process controls.
- **The relay stores it** → it is a *workspace* concern on the machine's page (Permissions, the
  per-workspace name override) and is not offered as "this machine's configuration".

## 3. Decisions

| # | Decision |
|---|---|
| **D1** | **One section list, two rails.** `components/machine/sections.ts` defines the machine settings sections once — id, label key, and who owns the setting. `MachineSettingsPage` draws them as its rail; `SettingsModal` draws the daemon-owned ones nested under *This machine*. Neither host owns a section. |
| **D2** | **Node.js becomes a section of its own on the machine page**, for every machine including this box. The `machineId !== localMachineId` gate is deleted. `MachineSettingsSection` gains `"node"`. |
| **D3** | **`GeneralSection` edits the daemon's default name**, for whichever machine the page is about, through `machine.name.write` — which the daemon already answers over the local socket unconditionally and over a relay for the owner. `DefaultMachineName` is deleted; the read-only copy and its "open app settings" button on the General page are deleted with it. |
| **D4** | **App Settings › This machine lists Engine, then the daemon-owned machine sections**: General, Providers › Claude / Codex / Gemini, Node.js. Engine stays an app page (daemon URL, process controls, relay-only switch, status). The `node` page id becomes an alias that lands on the machine section of the same name, so the callers that pass it keep working. |
| **D5** | **`useLocalMachineId` is consulted in one place for these features**: `SettingsModal`, to name the subject of *This machine*. `GeneralSection`, `MachineSettingsPage` and `PluginStorePage`'s "Set up Node.js" no longer ask which box they are on — the plugin store button opens Machine Settings › Node.js for the plugin's machine, every time. |
| **D6** | **No gate on a section as a whole**, unchanged. Permissions already answers "local only" without a relay; a machine with no manage right sees disabled controls with the reason on them. |

### Why the modal embeds rather than links

A "This machine" row that closed the dialog and opened the machine page would be the smallest
change. It was rejected because the dialog is the one door that is open when nothing else is —
`AppShell` opens it on the daemon routes, the home page links to it, the plugin store links to
it — and sending each of those through a second navigation to reach a field they could have
been shown is friction for no gain. The list-plus-two-rails shape costs one small module and
lets the dialog edit in place.

### Why the rail is not one component with a `variant`

The two hosts' rails differ in chrome (a page's `bg-background` selection against a dialog's
`bg-accent`, measured by `palette-alpha.spec.ts`), in depth, and in what surrounds them. A rail
component that knew both would be two rails in one file. What is shared is the *list* and the
*body*; each host maps the list into its own buttons, which is a dozen lines it already has.

## 4. Shapes

### 4.1 `components/machine/sections.ts`

```ts
export type MachineSettingsSection = "general" | "permissions" | "providers" | "node" | "view";
// (moves here from workspacePages/route.ts, which re-exports it)

export type SettingOwner = "daemon" | "relay" | "gui";

export interface MachineSectionDef {
  id: MachineSettingsSection;
  labelKey: MessageKey;
  /** Who stores what the section edits. `SettingsModal` shows the `daemon` ones. */
  owner: SettingOwner;
}

export const MACHINE_SECTIONS: readonly MachineSectionDef[] = [
  { id: "general",     labelKey: "machine.settings.general",     owner: "daemon" },
  { id: "permissions", labelKey: "machine.settings.permissions", owner: "relay"  },
  { id: "providers",   labelKey: "machine.settings.providers",   owner: "daemon" },
  { id: "node",        labelKey: "machine.settings.node",        owner: "daemon" },
  { id: "view",        labelKey: "machine.settings.view",        owner: "gui"    },
];

export const PROVIDER_VENDORS: readonly Vendor[] = ["claude", "codex", "gemini"];
export const VENDOR_LABELS: Record<Vendor, string>;
```

The order is the machine page's today, with Node.js after Providers: "how it signs in to each
agent, then what it runs plugin services with". `General` is `daemon` even though it also
carries the per-workspace override, because the override renders only where a relay is in front
of the machine and says so (`renameBlock` → `local`) where there is not.

### 4.2 `components/machine/MachineSectionBody.tsx`

```ts
export function MachineSectionBody(props: {
  machineId: string;
  machineName: string;
  section: MachineSettingsSection;
  vendor: Vendor;
  fetchImpl?: typeof fetch;
}): JSX.Element
```

The `switch` that is the content half of `MachineSettingsPage` today, moved. Its lazy-mount
rules move with it and keep their comments: Providers and Permissions mount only while current
(each fires a read on mount); Providers is one element across the three vendors so the read
happens once per group. `node` renders `<NodeRuntimeSettings machineId standalone />`.

### 4.3 `MachineSettingsPage`

Keeps its header, `section`/`vendor`/`nonce` state and its rail chrome. The rail maps
`MACHINE_SECTIONS` instead of a local array; Providers is still the one group. The body is
`MachineSectionBody`. `onOpenSettings` is deleted from its props, from `WorkspacePageHost`'s
forwarding to it, and from `GeneralSection`.

### 4.4 `GeneralSection`

Two blocks, in this order:

1. **Default name** — the field from `DefaultMachineName`, addressed at the page's `machineId`:
   read on mount (and on local daemon state change, as before), placeholder = the daemon's own
   hostname, Save, Clear-by-emptying, the "clearing does not rename anything back" hint.
   Enabled when `useMachineAccessState(machineId) === "local"` or `useMachineManageable(machineId)`;
   otherwise disabled with `machine.settings.defaultNameDenied` as the title and on the page.
   A daemon too old to answer hides the block, as the old component did.
2. **Workspace name** — the existing override field, unchanged, under the heading it has now.

The `isThisBox` distinction, the read-only copy and the button are gone. Where the reader is,
and which box this is, no longer changes what the page offers.

### 4.5 `SettingsModal`

```
SETTINGS
  THIS MACHINE
    Engine
    General
    PROVIDERS
      Claude
      Codex
      Gemini
    Node.js
  Appearance
  Keybindings
  Account
  About
```

State: `page: SettingsPage` where `SettingsPage = "engine" | "machine" | "appearance" | …`,
plus `machineSection: MachineSettingsSection` and `vendor: Vendor` — the same pair
`MachineSettingsPage` keeps, for the same reason (Providers stays one element as the vendor
moves). `normalizeSection` maps `"connection"` → engine and `"node"` → machine/node.

Header crumb: *This machine › General*, *This machine › Providers › Claude*, *This machine ›
Engine*.

Subject: `useLocalMachineId()`; `machineName` from the local roster row, falling back to the
id. When there is no local machine (the web build, a daemon that has not connected), the machine
pages render one sentence — `settings.modal.noLocalMachine`: *"No engine is running on this
machine. Start one under Engine."* — rather than nothing, for the reason `standalone` exists.

### 4.6 `PluginStorePage`

The "Set up Node.js" button calls `openMachineSettings({ machineId, machineName, section: "node" })`
for every machine. `isThisBox` and `onOpenSettings` leave the component and `WorkspacePageHost`
stops forwarding `onOpenSettings` to it. (`LocalHomePage` keeps its link to the dialog — that
one really is about the app's daemon URL.)

## 5. Testing

Each fails before the change:

1. `SettingsModal` rail draws General, Claude, Codex, Gemini and Node.js under *This machine*
   beside Engine; choosing General renders the default-name field for the local machine id;
   `normalizeSection("node")` lands on the machine Node.js page.
2. `MachineSettingsPage` has a Node.js rail entry and renders `NodeRuntimeSettings` for the
   **local** machine id too.
3. `GeneralSection` writes `machine.name.write` for its `machineId` from the default-name
   field, is disabled with a reason where the reader may not manage the machine, and has no
   "open app settings" button.
4. `EngineSettings` renders no machine-name field.
5. `PluginStorePage`'s Set up Node.js opens Machine Settings › Node.js for the local machine.
6. `MACHINE_SECTIONS` order and owners; `MachineSectionBody` mounts Providers once across vendors.

Plus screenshots: the dialog on General and on Providers › Claude; the machine page on Node.js.
Existing e2e specs that look for the machine-name field on Engine move to General.

## 6. Review triage

One independent Codex pass over the product diff (pasted inline; it cannot read files on this
machine) returned two findings. Both confirmed against the source and fixed, each with a test.

| # | finding | verdict |
|---|---|---|
| 1 | `DefaultNameField` clears its CAS token in an effect when `machineId` changes, so one render can pair the new id with the old token. Reachable once, when the local row moves from `"local"` to the daemon's real id | **confirmed, fixed** — the field is keyed on `machineId`, so an identity change is a remount and the invariant holds by construction |
| 2 | both name fields used fixed element ids; the dialog can render this box's General over a machine page that has its own mounted, so two labels named one id | **confirmed, fixed** — `useId()` per instance; a test mounts two Generals and fails with fixed ids |

It also checked, and did not fault: the three `normalizeSection` aliases, the no-local-machine
sentence, the machine page for a machine that is not this box, Providers staying one element across
vendor clicks in the dialog, and `aria-current` uniqueness.

## 7. Non-goals, recorded so they are not mistaken for oversights

- **Storage.** `models.custom.<vendor>` in `config.json` and per-profile `models` in
  `providers.json` are two lists that feed one picker, under two CAS tokens and two locks. The
  split is justified today (tokens must be `0o600`); the protocol doc comments at
  `binding.ts:626` and `commands.ts:764` still describe the pre-split layout and are wrong.
  Worth a pass of its own; not this one.
- **The Providers write gate.** `ProvidersSection` enables controls on `useMachineWritable`
  (CanWrite) while the daemon refuses relay writes below `Role::Owner`. Pre-existing; the
  default-name field here gates on manage, which is closer, and the daemon's refusal is
  surfaced either way.
- **Permissions and View in the dialog.** Relay- and GUI-owned; the dialog says "this machine's
  configuration" and those are not.
- **Deleting `useLocalMachineId`.** It still has one caller with a real question.
