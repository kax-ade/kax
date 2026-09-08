# Plugin Scope Model — PR 3 (availability layers and cleanup)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enablement gets its app-wide layer: an *installed* set in the GUI's own config, over the per-machine *enabled* set the daemon holds. App-level plugins (theme, pet) live entirely in that layer and work with no daemon. The last plugin-id tables leave the host, and a test fences the three registries against each other.

**Architecture:** `Settings.installedPlugins?: string[]` (absent = never seeded; seeded once from the first roster's enabled ids) and `Settings.pluginWidgets` join the persisted GUI document. Availability becomes one rule: an `app` contribution is offerable iff installed; any other iff installed **and** enabled on the machine. `contributionOffered`, `contributionAvailability`, `pluginTabState` and the Store all read it. The widget layer and the theme list derive app-level plugins from the client's bundled manifests, so they need no roster. Manifests declare `icon`; `pluginIcon.tsx` keeps only a glyph set keyed by name.

**Spec:** `docs/superpowers/specs/2026-09-07-plugin-scope-model-design.md` §3, §5 (widgets), §8, D5.

**Decisions made here:**
- *Undefined `installedPlugins` means nothing is installed yet*, not "everything". A permissive default would show the pet to every fresh user for the moment between boot and the first roster, then hide it — a flicker the strict reading avoids. The seed at the first roster keeps existing users' plugins.
- *Install also enables on the Store's current machine* when the plugin has machine-level contributions and the reader may write there. Two toggles exist (D5, reading 1), but "Install" must produce a working plugin in one click; the per-machine switch is for turning it off somewhere, or on elsewhere.
- *App-only plugins ignore the roster's `enabled` bit.* Their manifest is the client's bundled copy; the daemon has no part in a theme or the pet.

---

### Task 1: Settings fields, store actions, seeding
**Files:** `store/store.ts` (PersistedSettings, defaultSettings, parseSettings, currentSettings, `setPluginInstalled`, `setPluginWidgets`), `store/controller.ts` (`applyPlugins` seeds once), tests `store/installedPlugins.test.ts`.
Rules: `parseSettings` keeps `installedPlugins` absent when absent (never invents `[]`); `setPluginInstalled(id, true|false)` persists; seeding in `applyPlugins`: `if (state.installedPlugins === undefined) setInstalledPlugins(roster.filter(enabled).map(id))`. Test: absent → seeded from the first roster, `[]` → never re-seeded, explicit set survives a roster.

### Task 2: One availability rule
**Files:** `workbench/pluginScope.ts` (`contributionOffered(plugin, id, level, installed)`), `components/openPlugin.ts` (`not-installed` reason, reads `state.installedPlugins`), `workbench/pluginRestore.ts` (`installed` fact → `gone(not-installed)` right after `no-bundle`), `plugins/hostRuntime.ts` + `hostInstall.ts` (`isPluginInstalled(pluginId)` on the seam), `workbench/pluginPane.tsx` (facts include installed; `frameStatus` for app frames reads installed, `rosterMachineId` goes), `components/pluginHeaderActions.ts` (`installed` param; widgets from bundled manifests), `components/PluginWidgetLayer.tsx` (no machine at all), `theme/pluginThemes.ts`/`availableThemes.ts` (bundled manifests ∩ installed), `components/PluginTabPlaceholder.tsx` + i18n (`goneNotInstalled`). Tests updated/added per file.

### Task 3: Widget prefs into the GUI document
**Files:** `workbench/pluginWidgets.ts` gains `installPluginWidgetStorage({ read, write })` (default: memory); `hostInstall.ts` installs it over the store and migrates the old `cadre.pluginWidgets` localStorage key once (adopt, then remove). Test: migration adopts and deletes; writes land in the store.

### Task 4: Store UI — two layers
**Files:** `workspacePages/PluginStorePage.tsx`, i18n. Card action: Install / Uninstall (app layer, `setPluginInstalled`; Install also `setMachinePluginEnabled(true)` on the current machine when writable and the plugin has machine contributions). Once installed and machine-scoped: a switch "Enabled on ‹machine›". App-only plugins: no machine row, and no "needs Node"/offline gating. "Installed" filter reads the app layer. Tests updated.

### Task 5: Manifest `icon`
**Files:** `packages/protocol/src/plugins.ts` (`PluginIcon = { name: z.enum([...glyph names]), tone: z.enum([...]) }`, optional on the manifest), regenerate, six manifests, `components/pluginIcon.tsx` keyed by glyph/tone name with a `Puzzle`/slate fallback, scenario fixture rosters carry `icon`.

### Task 6: Registry fence
**Files:** `workbench/pluginBundles.test.ts`: every `editor`/`widget` contribution in a bundled manifest has a bundle URL and vice versa; every bundled manifest is one `plugins/*/manifest.json` byte-for-byte.

### Task 7: Harness, e2e, suites, review, PR
Scenarios seed `installedPlugins` (the enabled set) where they seed a roster; e2e: pet floats with the machine offline (app-level needs no daemon); Store installs in one click and the per-machine switch turns it off; theme available with no roster. Full suites, screenshots of the Store, Codex pass, triage, PR.
