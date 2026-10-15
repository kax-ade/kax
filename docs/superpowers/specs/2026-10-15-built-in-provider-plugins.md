# Built-in provider plugins

Date: 2026-10-15
Status: implemented on branch `worktree-provider-plugins`. Not merged.

## Problem

The plugin-composition design (2026-10-13) planned for Claude, Codex and Gemini to become plugins
registered against `cadre.agentProvider@1`. Its first provider step says to "migrate bundled
providers onto the registry with their current compiled Rust drivers". In that step the packages
own the declaration and configuration, while a declared driver maps to a compiled registry entry.

What #1257 shipped was a single compiled descriptor table (`providers.ts`, mirrored in
`providers.rs`) and the worker IPC crates. No `agentProvider` contribution kind exists and no
package declares a provider. The Plugins page therefore lists no Claude or Codex, and a provider
cannot be turned off.

## Decision

1. **A new contribution kind, `agentProvider`.** It carries an `id`, the contract range it speaks
   (`version`, e.g. `^1.0.0` of `cadre.agentProvider`), and a `provider`, which is the existing
   wire `ProviderDescriptor`. Nothing new is invented for the descriptor itself.
2. **Three built-in packages: `cadre.claude`, `cadre.codex` and `cadre.gemini`.** Each is
   manifest-only, like `cadre.github`, with one `agentProvider` contribution.
   - The manifests are **generated** from `PROVIDERS` by `pnpm --filter @cadre/protocol generate`
     into `schema/generated/provider-plugins/<vendor>.json`.
   - `PROVIDERS` stays the authoring source this stage. The daemon's own behaviour, such as the
     default driver, mode table and CLI recommendations, still reads the compiled table. Letting a
     package's copy diverge from it would give two answers to one question.
   - The generated-artifact fence keeps the two equal.
3. **The daemon embeds those manifests** (`include_str!`) and loads them as `bundled` packages
   **straight from memory**, through the same engine and package checks as a shipped package. They
   are reported under `<state_dir>/builtin-plugins/<id>`, and nothing is written there.
   - They are embedded rather than shipped in `plugins/` because a daemon with no app bundle (a
     CLI install, or a dev checkout without built packages) has no bundled plugin root. A Claude
     that existed only as a file there would vanish on exactly those machines.
   - They are not written to disk, because they name no file. A write would only add ways to turn
     a provider off by accident: an unwritable state dir, or two roster reads racing one write.
   - A bundled-root package with the same id takes precedence. None exists today.
   - An installed copy never shadows them, including one that predates the install refusal; it is
     listed under *Not loaded* instead.
4. **The rules for an `agentProvider` contribution**, checked when a package loads (Rust), when a
   manifest is validated (`validatePluginManifest`) and when one is published (Go registry):
   - At most one per package.
   - A built-in provider id (`claude`, `codex`, `gemini`) may be declared only by `cadre.<id>`.
     Any other id must be namespaced under the declaring plugin (`<pluginId>.<name>`).
   - The contract range must admit `1.0.0`.
   - **This build runs only its built-in providers.** The daemon refuses a package whose provider
     is not built in, or whose `session` driver is not a compiled driver of that provider. Such a
     package lands under *Broken* with that sentence. Third-party drivers are the worker stage.
   - Installing a package that claims a built-in provider id is refused. The built-ins update with
     CADRE, so a registry copy cannot replace the compiled driver it would describe.
5. **They are on by default.** Nothing is enabled by default in the plugin system, so a one-time
   migration (`provider_split_version`, modelled on `forge_split_version`) adds all three ids to
   the enabled set, on new and existing installs alike. Turning one off afterwards holds.
   - **Until that migration is on record, the gate keeps every provider on.** If its write never
     landed, the providers are missing from the enabled set because of a disk problem, not because
     somebody turned them off.
   - **An unreadable `plugins.json` changes nothing.** It says nothing about what was decided, so a
     gate that already has an answer keeps it, and a provider somebody turned off stays off. Only a
     daemon's first read, with no answer yet, opens the gate, as an unmigrated machine would.
6. **Turning a provider off is enforced at one funnel, `BridgedAdapter`.** A shared
   `ProviderGate` is recomputed whenever plugin state settles. A provider is on when an enabled,
   unblocked package contributes it. When it is off:
   - `probe()` reports the vendor unavailable, with the reason "Claude is turned off in this
     machine's Plugins." Every picker that already honours `unavailable` greys it out with that
     sentence, and the vendor leaves `capabilities`.
   - `start()` refuses a spawn, or the resume of a dormant chat, with the same sentence.
   - Running chats keep running. History stays readable. The read-only mirror of terminal sessions
     is unchanged, because reading is not running.
   - A registry built without a gate (tests, worker registrations) behaves as before.
7. **The client** shows the kind in the Store (an *Agent* filter, with the provider's own icon). It
   re-asks `daemon.info` whenever a roster update for the local machine switches a provider on or
   off, so the pickers update without a reconnect.
   - That covers every window, not only the one that made the change, because every roster write
     is broadcast to all windows.
   - A relay machine updates at its next connect; until then a spawn is refused with the sentence
     above.

## Compatibility

- An **older client** decodes the roster tolerantly. A package whose only arm is an unknown kind
  is listed under *unreadable* ("made for a newer CADRE"). Nothing else changes for it.
- An **older daemon** never sees these packages: they are embedded in the new daemon.
- The schema adds one exported definition. The census counts, the Go conformance artifact and the
  registry's embedded schema copy are regenerated.

## Not in this change

- **Reading the advertised descriptor in the client.** 18 client files still read `PROVIDERS`.
  Moving them onto `MachineProvider.descriptor` is the next step and makes no difference to
  built-ins, whose two copies are equal.
- Making the package the authoring source of the descriptor, with `PROVIDERS` generated from it.
- Third-party provider packages with worker drivers, which is the stage 6 remainder.
