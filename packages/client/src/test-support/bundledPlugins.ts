/**
 * Whether this build ships any bundled plugin: `false` only in a checkout without `plugins/` (#740).
 *
 * A test case that asserts something about **the bundled plugins themselves** -- a manifest this
 * build ships, a widget or theme only a bundled plugin contributes -- is written
 * `it.skipIf(!BUNDLED_PLUGINS_PRESENT)(…)`. With `plugins/` checked out it runs exactly as before.
 * Without it the seam's manifest list is empty (`src/plugins/bundled/manifests.none.ts`), so the
 * case has nothing to assert and vitest reports it as **skipped**, per case, in the run's own skip
 * count -- never as a pass. Where `CADRE_REQUIRE_PLUGINS=1` (every CI workflow that fetches the
 * submodule) the vite config refuses a missing `plugins/` outright, so these never skip there.
 *
 * Use it only for a case that needs a bundled plugin to exist. A case about the plugin *machinery*
 * should build its own manifest and stay unconditional.
 */
import { bundledPluginManifests } from "../workbench/pluginFrames.js";

export const BUNDLED_PLUGINS_PRESENT = bundledPluginManifests().length > 0;
