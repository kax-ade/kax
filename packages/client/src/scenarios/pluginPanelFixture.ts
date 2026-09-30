/**
 * The `panelSection` / `panelView` fixture: a real package the scenario harness serves.
 *
 * # Why this exists at all, and why it is hand-written
 *
 * Every other plugin frame this build ships is built from `plugins/<dir>/` through
 * `vite.plugin.config.ts` -- but `plugins/` is a submodule whose PRs live elsewhere, and P1's job is
 * the *host* half of the contract. So the fixture is a package the client owns: a manifest and one
 * self-contained document per contribution, served by the scenario harness's asset source the way a
 * daemon would serve a real package's files.
 *
 * The document speaks the bridge protocol directly rather than importing
 * `@cadre/plugin-frame-runtime`. That is deliberate, and it is the stronger test: the runtime is a
 * separate repo, so a fixture that imported it would be asserting that repo's behaviour and would
 * break when it changed. What this asserts is what the *host* must send -- the `init` that carries
 * the port and the tokens, and the two push messages -- which is exactly the half under test here.
 * What the runtime must do to consume them is reported in the PR, not simulated.
 *
 * # What the frame reports back
 *
 * It writes what it received onto `document.body`, so a test reads the contract off the DOM the
 * frame actually built. Nothing here talks to the host after the handshake: a frame that answers a
 * question would be testing the host's reply path, which is not what changed.
 */

import type { MachinePluginStateMsg, PluginManifestMsg } from "@cadre/protocol";

export const PANEL_FIXTURE_PLUGIN_ID = "cadre.panel-fixture";
export const PANEL_FIXTURE_SECTION_ID = "cadre.panel-fixture.commits";
export const PANEL_FIXTURE_VIEW_ID = "cadre.panel-fixture.commit";

/**
 * The frame document, verbatim.
 *
 * Two attributes carry the whole contract into the DOM: `data-cadre-fixture-mode` is the `mode` the
 * init's tokens reported, and `data-cadre-fixture-locale` is the locale last seen -- from `init`,
 * or from a `locale.changed` push. A theme push rewrites `data-cadre-fixture-background` with the
 * `--background` value it carried. All three are read by the e2e spec.
 *
 * `type="module"` with a non-empty body is what `frameLoader.ts`'s `planDocument` requires, and
 * nothing here fetches anything, which is its other rule.
 */
const FRAME_DOCUMENT = `<!doctype html>
<title>CADRE panel fixture</title>
<style>
  /* Nothing here is a copy of the host's palette: every value comes off the bridge, which is the
     whole point of the token contract. A frame that hard-coded these is the defect it fixes. */
  html, body { margin: 0; }
  [data-cadre-fixture] { padding: 8px; background: var(--background); color: var(--foreground);
    font-family: var(--font-body); font-size: var(--text-sm); border-radius: var(--radius);
    border: 1px solid var(--border); }
  [data-cadre-fixture] small { color: var(--muted-foreground); font-size: var(--text-2xs); }
</style>
<div data-cadre-fixture id="fixture">panel fixture</div>
<script type="module">
  const root = document.querySelector("[data-cadre-fixture]");
  const apply = (tokens) => {
    if (!tokens) return;
    // Written onto the frame's own root as custom properties, which is what a real frame does with
    // them -- the values are read here and used by this document's own CSS, never the host's.
    for (const [name, value] of Object.entries(tokens.colors)) root.style.setProperty("--" + name, value);
    for (const [name, value] of Object.entries(tokens.shape)) root.style.setProperty("--" + name, value);
    for (const [name, value] of Object.entries(tokens.fonts)) root.style.setProperty("--" + name, value);
    for (const [name, value] of Object.entries(tokens.type)) {
      root.style.setProperty("--text-" + name, value.size);
      root.style.setProperty("--text-" + name + "--line", value.lineHeight);
    }
    if (tokens.ringStyle) root.style.setProperty("--ring-style", tokens.ringStyle);
    // The observable facts the e2e spec reads, kept alongside the styling rather than instead of it.
    root.dataset.cadreFixtureMode = tokens.mode;
    root.dataset.cadreFixtureBackground = tokens.colors.background ?? "";
    root.dataset.cadreFixtureRadius = tokens.shape.radius ?? "";
    root.dataset.cadreFixtureFont = tokens.fonts["font-body"] ?? "";
    root.dataset.cadreFixtureBodySize = tokens.type.sm?.size ?? "";
    root.dataset.cadreFixtureRingStyle = tokens.ringStyle ?? "";
    root.innerHTML = "panel fixture \u00b7 " + tokens.mode
      + " <small>(" + (tokens.colors.background ?? "no background token") + ")</small>";
  };
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const value = event.data;
    if (!value || value.type !== "cadre-plugin-bridge.init" || event.ports.length !== 1) return;
    // The handshake, as the real runtime's connect() does it: the parent's init is the grant.
    root.dataset.cadreFixturePlugin = value.pluginId;
    root.dataset.cadreFixtureContribution = value.contributionId;
    root.dataset.cadreFixtureInstance = value.instanceId;
    root.dataset.cadreFixtureLocale = value.locale ?? "";
    apply(value.tokens);
    const port = event.ports[0];
    port.onmessage = (reply) => {
      const message = reply.data;
      if (!message || typeof message.type !== "string") return;
      if (message.type === "cadre-plugin-bridge.tokens") apply(message.tokens);
      else if (message.type === "cadre-plugin-bridge.locale.changed") {
        root.dataset.cadreFixtureLocale = message.locale;
        root.dataset.cadreFixtureLocalePushes = String(Number(root.dataset.cadreFixtureLocalePushes ?? 0) + 1);
      }
    };
    port.start();
    root.dataset.cadreFixtureReady = "true";
  });
</script>
`;

/** The frame documents, by the `entry` path a contribution names. */
export const PANEL_FIXTURE_FRAMES: Readonly<Record<string, string>> = {
  "frame/fixture.section.html": FRAME_DOCUMENT,
  "frame/fixture.view.html": FRAME_DOCUMENT,
};

/**
 * The fixture package's manifest.
 *
 * `app`-minimum so it is offered without a machine's say, and `session`-maximum so the Summary
 * card's session-scoped panel may hold it -- which is the level the card stands at.
 */
export const PANEL_FIXTURE_MANIFEST: PluginManifestMsg = {
  id: PANEL_FIXTURE_PLUGIN_ID,
  name: "Panel Fixture",
  version: "1.0.0",
  engines: { cadre: "*" },
  description: "A package the client owns: one Summary-card section and one right-panel view.",
  permissions: [],
  contributions: [
    {
      kind: "panelSection",
      panel: "summary",
      id: PANEL_FIXTURE_SECTION_ID,
      title: "Fixture commits",
      // `compact` is what makes the host draw a collapse control, which the e2e spec exercises.
      sizeHint: "compact",
      scope: { min: "app", max: "session" },
      entry: "frame/fixture.section.html",
    },
    {
      kind: "panelView",
      id: PANEL_FIXTURE_VIEW_ID,
      title: "Fixture commit",
      scope: { min: "app", max: "session" },
      entry: "frame/fixture.view.html",
    },
  ],
} as unknown as PluginManifestMsg;

/** The fixture as a daemon would report it, with `enabled` the machine's answer. */
export function panelFixture(enabled = true): MachinePluginStateMsg {
  return {
    manifest: PANEL_FIXTURE_MANIFEST,
    enabled,
    installed: { version: "1.0.0", source: "bundled", installedAt: "2026-09-01T00:00:00Z", platform: "any" },
  };
}
