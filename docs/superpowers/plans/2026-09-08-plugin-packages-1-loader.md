# Plugin Packages — Plan 1: packages and the loader

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The daemon's plugin roster comes from package directories (bundled and installed) instead of `include_str!`, plugin frame documents travel from the daemon to the client at runtime and run through one hashed loader frame, and UI Studio runs on a manifest-driven generic Node router — with the app behaving exactly as before from the outside.

**Architecture:** Spec `docs/superpowers/specs/2026-09-08-plugin-packages-design.md` §1, §2.1, §2.3 (`asset.read`), §2.4, §2.5, §3.1–3.4, §5. A package is a directory `{manifest.json, icon.*, frame/<contribution>.html, service/...}`. `crates/cadred/src/plugins/packages.rs` loads a roster from two roots; `plugins/node_service.rs` routes `plugin.call`s for any manifest-declared Node service; `machine.plugins.asset.read` streams a package file as binary chunks; the client's `plugin-frame-loader.html` (the only CSP-hashed frame) receives a package's frame HTML over `postMessage` and executes its module scripts via `blob:` imports.

**Tech Stack:** Zod → JSON Schema → generated Rust (`pnpm --filter @cadre/protocol generate` then `cargo run -p cadre-protocol --bin generate`); Rust (`cadred`, `semver` crate added); TypeScript client (vitest, Playwright); Node build scripts under `packages/client/scripts`.

**Working rules for every task:**
- Work in the worktree `.claude/worktrees/plugin-packages` (branch `worktree-plugin-packages`). Never touch the primary checkout.
- Rust tests: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred <filter>`; TS tests: `pnpm --filter @cadre/client exec vitest run <files>` (never `npx vitest`); protocol tests: `pnpm --filter @cadre/protocol test`.
- Every source file in this repo is CRLF. Do not run `sed -i`; use the Edit tool.
- Commit after every task with a Conventional Commits message, scope `cadred` / `desktop` / `protocol` as the diff dictates. Commits are signed automatically; never pass `--no-gpg-sign`.

---

## Post-merge amendments (read before Tasks 6–17)

After Task 5 the branch merged `origin/main` (24 commits, merge `efc38c67`), which had landed the
plugin **scope model** (#640 and neighbours). Tasks 0–5 were reconciled in that merge; Tasks 6–17
below were written against the pre-merge tree and must be read with these deltas:

1. **`native` is spelled `daemon`.** `PluginServiceRuntime = "node" | "daemon"`, **optional**
   (absent = node), generated as `PluginServiceRuntime::{Node, Daemon}`. Wherever a task says
   `native` for a service runtime, read `daemon`; the node-service rule (entry + methods required)
   applies to `None | Some(Node)`. `PluginFrameKind`'s `native` (godot-play's editor frame) is
   unrelated and stays.
2. **Seven built-ins, not six**: `gear-zero-sync` (daemon-runtime service + one editor frame,
   `plugins/gear-zero-sync/`, `crates/cadred/src/gear_zero_sync/`, bridge
   `packages/client/src/plugins/gearZeroSyncBridge.ts`, no icon — do not invent one). Every count,
   id list and fixture loop gains it. 3d-previewer also gained a **daemon service**
   (`3d-previewer.service`, `crates/cadred/src/scene_assets.rs`).
3. **aseprite is gone** (specs, bridge, `legacyPixelContract.ts`, `pixel-legacy.json`, testOnly
   frames). Drop every aseprite/`testOnly` step from the tasks below.
4. **Every contribution carries `scope { min, max }`** (`PluginScope`); manifest fixtures in tests
   must include it. `@cadre/protocol` exports zod-free `plugin-anchors`; Rust has
   `cadre_protocol::plugin_anchors` and `plugins::scope_refusal` (the relay host applies it before
   routing) — keep both untouched.
5. **`pluginPane.ts` is now `pluginPane.tsx`.** The sandbox is already decided from the manifest's
   `permissions` (`pluginFrameSandbox(permissions)`: `allow-downloads` iff `downloads` is declared) —
   Task 13 keeps that function's semantics and only moves it to `pluginFrames.ts`; there is no
   sandbox-by-kind. Tab liveness runs through `pluginRestore.ts` (`pluginTabState(facts)`), whose
   `bundled: pluginBundleUrl(...) !== undefined` fact becomes "the roster names an entry for this
   contribution" (`pluginFrameEntry(...) !== undefined`). `pluginScope.ts`'s
   `bundledPluginManifest()` fallback (static JSON imports of the seven manifests, in
   `pluginBundles.ts`) may stay as a fallback for an unread roster, but it moves to `pluginFrames.ts`
   with the rest of what survives from `pluginBundles.ts`.
6. **`hostInstall.ts`** registers five bridges (`AssetStudio`, `UiStudio`, `ThreeDPreviewer`,
   `GodotPlay`, `GearZeroSync`); `pluginWorkspace`/`pluginTargetWritable` take a `PluginWriteScope`.
   Task 12's `setPluginAssetSource` install goes beside those.
7. **Rust `daemon.rs`** registers `asset_studio`, `ui_studio`, `godot_play`, `scene_assets` and
   `gear_zero_sync` routers on `PluginsShared`. Task 8 converts **only** `ui_studio` to the generic
   node router; the other four stay `daemon`.
8. **`MachinePluginsResult`** carries upstream's `supportedLevels` beside `broken`/`installing`;
   `result()` fills all three.
9. `csp.spec.ts` is red on this branch until Task 17 (4 cases: it hard-codes the pre-loader hash
   list and loads package frames under the shipped policy). Do not patch it before Task 17.
10. Two upstream `gear_zero_sync::tests` assert Unix file modes and fail on Windows regardless of
    this branch; they are not this plan's.

## File structure

**New**
- `packages/client/e2e/plugin-frame-loader-blob.spec.ts` — engine proof (Task 0)
- `packages/client/plugin-frame-loader.html`, `packages/client/src/plugins/frameLoader.ts` — the loader frame
- `packages/client/scripts/build-plugin-packages.mjs` — builds `plugins/<dir>/dist/`
- `packages/client/src/workbench/pluginFrames.ts` — sandbox tokens + frame entry lookup (replaces `pluginBundles.ts`)
- `packages/client/src/workbench/pluginFrameLoader.ts` — loader document state (replaces `pluginAssetOrigin.ts`)
- `packages/client/src/workbench/pluginAssets.ts` — `readPluginAsset` + source seam + cache
- `packages/client/src/plugins/pluginAssetClient.ts` — the engine-backed asset source
- `plugins/frame-runtime/service-ipc.mjs` — the JS half of `cadre-plugin-ipc`
- `crates/cadred/src/plugins/packages.rs` — roster loader and package validation
- `crates/cadred/src/plugins/node_service.rs` — generic Node service router
- `crates/cadred/tests/fixtures/plugin-packages/` — fixture packages for Rust tests

**Modified**
- `packages/protocol/src/plugins.ts`, `commands.ts`; generated artifacts; `crates/cadre-protocol/src/generated.rs`
- `plugins/*/manifest.json`, `plugins/*/icon.svg` (new files), `packages/client/plugin-frames.json`
- `crates/cadred/src/plugins.rs` → `crates/cadred/src/plugins/mod.rs`; `paths.rs`; `asset_studio/supervisor.rs`, `asset_studio/router.rs`; `daemon.rs`; `host.rs`; `Cargo.toml`
- `crates/cadred/src/ui_studio.rs` — **deleted**
- `packages/client/src/workbench/pluginPane.ts`, `pluginBridge.ts`, `pluginRegistry.ts`; `src/plugins/hostInstall.ts`; `src/components/pluginProjects.ts`, `pluginIcon.tsx`; `src/store/controller.ts`; `packages/transport/src/multi-machine.ts`; `src/scenarios/registry.tsx`, `main.tsx`; `src/main.tsx`
- `packages/client/vite.config.ts`, `vite.plugin.config.ts`, `scripts/plugin-frame-csp.mjs`, `scripts/tauri.mjs`, `scripts/pack-sidecar.mjs`, `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/src/paths.rs`
- `plugins/asset-studio/service.mjs`, `plugins/ui-studio/service.mjs`
- `.gitignore`

---

### Task 0: Prove a sandboxed frame can `import()` its own `blob:` URL under Chromium and WebKit

The entire design rests on this. It runs first, alone, and if WebKit fails the plan stops and the spec's §3.3 is redesigned before any other task.

**Files:**
- Create: `packages/client/e2e/plugin-frame-loader-blob.spec.ts`
- Modify: `packages/client/playwright.config.ts` (add a `webkit` project used only by this spec)

- [ ] **Step 1: Install the WebKit engine for Playwright**

Run: `pnpm --filter @cadre/client exec playwright install webkit`
Expected: ends with the WebKit build downloaded (or "already installed").

- [ ] **Step 2: Write the spec**

```ts
/**
 * The one assumption plan 1 of the plugin-packages design cannot reason its way to: a
 * `sandbox="allow-scripts"` frame (opaque origin) executing a module it minted itself as a `blob:`
 * URL, under a parent CSP whose `script-src` carries hashes plus `blob:`. Chromium is WebView2;
 * WebKit is WKWebView and WebKitGTK. Both must pass or the loader design changes.
 */
import { test, expect } from "@playwright/test";

const LOADER = `<!DOCTYPE html><html><body><script type="module">
window.addEventListener("message", async (event) => {
  if (event.source !== window.parent) return;
  const html = event.data && event.data.html;
  if (typeof html !== "string") return;
  document.documentElement.innerHTML = html;
  for (const script of Array.from(document.querySelectorAll('script[type="module"]'))) {
    const url = URL.createObjectURL(new Blob([script.textContent], { type: "text/javascript" }));
    try { await import(url); } finally { URL.revokeObjectURL(url); }
  }
  window.parent.postMessage({ type: "loaded", text: document.body.textContent }, "*");
});
</script></body></html>`;

const PLUGIN_DOCUMENT = `<html><head><style>body{color:rgb(1,2,3)}</style></head><body><div id="root"></div>
<script type="module">globalThis.__order = ["a"]; document.getElementById("root").textContent = "first";</script>
<script type="module">globalThis.__order.push("b"); document.getElementById("root").textContent += " second";</script>
</body></html>`;

test("a sandboxed frame executes a posted document's modules in order via blob imports", async ({ page }) => {
  await page.route("**/host.html", (route) => route.fulfill({
    status: 200,
    headers: {
      "content-type": "text/html",
      "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'",
    },
    body: `<!DOCTYPE html><html><body><script>
      window.__result = new Promise((resolve) => window.addEventListener("message", (e) => { if (e.data && e.data.type === "loaded") resolve(e.data.text); }));
      const iframe = document.createElement("iframe");
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.addEventListener("load", () => iframe.contentWindow.postMessage({ html: ${JSON.stringify(PLUGIN_DOCUMENT)} }, "*"));
      iframe.srcdoc = ${JSON.stringify(LOADER)};
      document.body.appendChild(iframe);
    </script></body></html>`,
  }));
  await page.goto("http://cadre-loader.test/host.html");
  const text = await page.evaluate(() => window.__result as Promise<string>);
  expect(text.trim()).toBe("first second");
});
```

Note `'unsafe-inline'` here is only for the *host page's* bootstrap script in this fixture; the loader itself is an inline module inside `srcdoc` and inherits that policy. The shipped app hashes the loader instead — what this spec proves is the `blob:` import inside the sandboxed frame.

- [ ] **Step 3: Add a webkit project to `playwright.config.ts`**

Open `packages/client/playwright.config.ts`. Find the `projects:` array. Add, keeping the existing chromium project untouched:

```ts
{
  name: "webkit-loader-proof",
  use: { ...devices["Desktop Safari"] },
  testMatch: /plugin-frame-loader-blob\.spec\.ts/,
},
```

(import `devices` from `@playwright/test` if the file does not already.) The chromium project must also match this spec — check its `testMatch`/`testIgnore` does not exclude it.

- [ ] **Step 4: Run under both engines**

Run: `pnpm --filter @cadre/client exec playwright test plugin-frame-loader-blob --project=chromium --project=webkit-loader-proof`
Expected: `2 passed`.

If WebKit fails: **stop the plan** and report the failure verbatim; the spec's §3.3 needs a different execution mechanism.

- [ ] **Step 5: Commit**

```bash
git add packages/client/e2e/plugin-frame-loader-blob.spec.ts packages/client/playwright.config.ts
git commit -m "test(desktop): prove blob module imports run in a sandboxed plugin frame

Chromium and WebKit both execute a posted document's inline modules,
in order, from blob: URLs the frame minted itself. This is the load-
bearing assumption of the plugin-packages loader (spec 2026-09-08 §3.3)."
```

---

### Task 1: Protocol — package manifest, roster state, and `machine.plugins.asset.read`

**Files:**
- Modify: `packages/protocol/src/plugins.ts`
- Modify: `packages/protocol/src/commands.ts` (the `ClientCommand` union, plugin block near line 965)
- Test: `packages/protocol/src/plugins.test.ts`
- Regenerate: `packages/protocol/schema/generated/*.json`, `crates/cadre-protocol/src/generated.rs`

- [ ] **Step 1: Write the failing tests**

Append to `packages/protocol/src/plugins.test.ts` (open it first and match its import style):

```ts
describe("PluginManifest as a package manifest", () => {
  const base = {
    id: "asset-studio",
    name: "2D Asset Studio",
    version: "0.3.0",
    engines: { cadre: ">=0.2.0" },
    permissions: [],
    contributions: [{ kind: "editor", id: "asset-studio.editor", title: "2D", entry: "frame/asset-studio.editor.html" }],
  };

  it("accepts a flat id and a publisher.name id, and refuses anything else", () => {
    expect(PluginManifest.safeParse(base).success).toBe(true);
    expect(PluginManifest.safeParse({ ...base, id: "cadre.asset-studio" }).success).toBe(true);
    for (const id of ["Asset", "a b", "a..b", ".a", "a.", "a/b", "a.b.c", "-a"]) {
      expect(PluginManifest.safeParse({ ...base, id }).success, id).toBe(false);
    }
  });

  it("requires a semver version and an engines.cadre range", () => {
    expect(PluginManifest.safeParse({ ...base, version: "0.3" }).success).toBe(false);
    expect(PluginManifest.safeParse({ ...base, version: "1.0.0-beta.1" }).success).toBe(true);
    const { engines: _dropped, ...withoutEngines } = base;
    expect(PluginManifest.safeParse(withoutEngines).success).toBe(false);
    expect(PluginManifest.safeParse({ ...base, engines: { cadre: "" } }).success).toBe(false);
  });

  it("constrains entries to frame/ and service/ file names and the icon to the two root names", () => {
    const editor = (entry: string) => PluginManifest.safeParse({ ...base, contributions: [{ ...base.contributions[0], entry }] }).success;
    expect(editor("frame/x.html")).toBe(true);
    expect(editor("x.html")).toBe(false);
    expect(editor("frame/../x.html")).toBe(false);
    expect(editor("frame/a/b.html")).toBe(false);
    expect(editor("frame/x.js")).toBe(false);
    expect(PluginManifest.safeParse({ ...base, icon: "icon.svg" }).success).toBe(true);
    expect(PluginManifest.safeParse({ ...base, icon: "icon.png" }).success).toBe(true);
    expect(PluginManifest.safeParse({ ...base, icon: "frame/icon.png" }).success).toBe(false);
  });

  it("a node service names an entry and its methods; a native one may omit both", () => {
    const service = (extra: object) => PluginManifest.safeParse({ ...base, contributions: [{ kind: "service", id: "x.service", name: "X", ...extra }] });
    expect(service({ runtime: "native" }).success).toBe(true);
    expect(service({ runtime: "native", entry: "service/service.mjs" }).success).toBe(true);
    expect(service({ runtime: "node", entry: "service/service.mjs", methods: [{ name: "status", access: "read" }] }).success).toBe(true);
    expect(service({ runtime: "node", methods: [{ name: "status", access: "read" }] }).success).toBe(false);
    expect(service({ runtime: "node", entry: "service/service.mjs" }).success).toBe(false);
    expect(service({ runtime: "node", entry: "service/service.mjs", methods: [{ name: "status", access: "read", secrets: true }] }).success).toBe(true);
    expect(service({ runtime: "node", entry: "../service.mjs", methods: [] }).success).toBe(false);
    expect(service({}).success).toBe(false);
  });
});

describe("the roster and the asset read", () => {
  it("MachinePluginState carries where a plugin came from and MachinePluginsResult lists broken directories", () => {
    const state = MachinePluginState.safeParse({
      manifest: { id: "a", name: "A", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [] },
      enabled: false,
      installed: { version: "1.0.0", source: "bundled", installedAt: "2026-09-08T00:00:00Z", platform: "win32-x64" },
      shadowed: { version: "0.9.0" },
    });
    expect(state.success).toBe(true);
    const result = MachinePluginsResult.safeParse({
      type: "machine.plugins.result",
      machineId: "m",
      plugins: [],
      broken: [{ directory: "C:/x/plugins/foo/1.0.0", reason: "manifest.json: missing field engines" }],
      installing: ["b"],
    });
    expect(result.success).toBe(true);
  });

  it("machine.plugins.asset.read names a machine, a plugin and a package-relative path", () => {
    expect(MachinePluginsAssetReadCmd.safeParse({ type: "machine.plugins.asset.read", machineId: "m", pluginId: "a", path: "frame/a.editor.html", requestId: "r" }).success).toBe(true);
    expect(MachinePluginsAssetReadCmd.safeParse({ type: "machine.plugins.asset.read", machineId: "m", pluginId: "a", path: "../x", requestId: "r" }).success).toBe(false);
    expect(PLUGIN_ASSET_CHUNK).toBe("plugin.asset.chunk");
  });
});
```

Add the new names to the test file's import from `./plugins.js`: `MachinePluginsAssetReadCmd`, `PLUGIN_ASSET_CHUNK`, `MachinePluginState`, `MachinePluginsResult`.

- [ ] **Step 2: Run to see them fail**

Run: `pnpm --filter @cadre/protocol exec vitest run src/plugins.test.ts`
Expected: FAIL — `MachinePluginsAssetReadCmd` is not exported; the engines case fails because `engines` is not required.

- [ ] **Step 3: Change the schemas**

In `packages/protocol/src/plugins.ts`:

Replace `export const PluginId = z.string().min(1).max(128);` with:

```ts
/**
 * `name` or `publisher.name`: lower-case, digits and dashes, one optional dot. The namespace is
 * optional until the registry lands (spec 2026-09-08 §1.3); bounded because the id names files and
 * directories on the daemon's disk (`<state_dir>/<id>.json`, `<state_dir>/plugins/<id>/`).
 */
export const PluginId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}(?:\.[a-z0-9][a-z0-9-]{0,63})?$/);
/** Semver with an optional pre-release, no build metadata: what `engines.cadre` ranges compare. */
export const PluginVersion = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
/** The CADRE versions a package works with, as a semver range (`>=0.2.0`, `^0.2`, `*`). */
export const PluginEngines = z.object({ cadre: z.string().min(1).max(64) });
export type PluginEnginesMsg = z.infer<typeof PluginEngines>;
```

Replace the `PluginEntry` declaration with:

```ts
/**
 * A file in the package the daemon reads and streams (`machine.plugins.asset.read`); never a URL.
 * One file name under `frame/`, so a manifest cannot name a path outside its own directory.
 */
export const PluginEntry = z.string().regex(/^frame\/[A-Za-z0-9._-]+\.html$/);
/** A Node service's entry: one file name under `service/`. */
export const PluginServiceEntry = z.string().regex(/^service\/[A-Za-z0-9._-]+\.mjs$/);
/** The icon file at the package root. Two names, nothing else, so an `<img>` never gets a path. */
export const PluginIcon = z.enum(["icon.png", "icon.svg"]);
```

Replace `PluginContributionService` with:

```ts
export const PluginServiceRuntime = z.enum(["node", "native"]);
export type PluginServiceRuntime = z.infer<typeof PluginServiceRuntime>;
export const PluginServiceAccess = z.enum(["read", "write"]);
/** One method the generic router admits: its name, whether it writes, and whether it is handed the plugin's secrets. */
export const PluginServiceMethod = z.object({
  name: z.string().min(1).max(128),
  access: PluginServiceAccess,
  secrets: z.boolean().optional(),
});
export type PluginServiceMethodMsg = z.infer<typeof PluginServiceMethod>;

/**
 * A background capability the daemon routes a `plugin.call` to. `node` runs `entry` under the
 * generic router with `methods` as its whitelist; `native` binds to a router compiled into the
 * daemon by plugin id (a package cannot claim one this build does not have), and may still name
 * an `entry` when that router supervises a Node child.
 */
export const PluginContributionService = z.object({
  kind: z.literal("service"),
  id: PluginContributionId,
  name: PluginContributionTitle,
  runtime: PluginServiceRuntime,
  entry: PluginServiceEntry.optional(),
  methods: z.array(PluginServiceMethod).optional(),
}).superRefine((service, ctx) => {
  if (service.runtime !== "node") return;
  if (service.entry === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entry"], message: "a node service names its entry" });
  if (service.methods === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["methods"], message: "a node service lists its methods" });
});
```

Check `schema/unions.test.ts`'s rule: a `superRefine`d object inside a discriminated union may not be accepted by zod's `discriminatedUnion`. If `PluginContribution` fails to construct, keep `PluginContributionService` a plain `z.object` and move the two rules into a `PluginManifest.superRefine` that iterates `contributions`. Either placement is fine; the tests above pin the behaviour, not the placement.

Replace `PluginManifest` with:

```ts
export const PluginManifest = z.object({
  id: PluginId,
  name: z.string().min(1).max(200),
  version: PluginVersion,
  engines: PluginEngines,
  description: z.string().min(1).max(2000).optional(),
  icon: PluginIcon.optional(),
  permissions: z.array(PluginPermission),
  contributions: z.array(PluginContribution),
  settings: z.array(PluginSettingField).optional(),
});
```

Replace `MachinePluginState` with:

```ts
/** Where a package on a machine came from. `bundled` ships with the app; the others were installed. */
export const PluginInstallSource = z.enum(["bundled", "registry", "url", "path"]);
export type PluginInstallSource = z.infer<typeof PluginInstallSource>;
/** `<os>-<cpu>` from `{win32,darwin,linux}-{x64,arm64}`, or `any` for a package with no native code. */
export const PluginPlatform = z.string().regex(/^(?:any|(?:win32|darwin|linux)-(?:x64|arm64))$/);
export const PluginInstalled = z.object({
  version: PluginVersion,
  source: PluginInstallSource,
  url: z.string().max(2048).optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  installedAt: z.string().min(1),
  platform: PluginPlatform,
});
export type PluginInstalledMsg = z.infer<typeof PluginInstalled>;
/** A bundled copy hidden by a user-installed one of the same id. */
export const PluginShadowed = z.object({ version: PluginVersion });

/** One plugin as a machine reports it: its manifest, whether it is enabled, and where it came from. */
export const MachinePluginState = z.object({
  manifest: PluginManifest,
  enabled: z.boolean(),
  /** Absent only from a pre-package daemon; new daemons always send it. */
  installed: PluginInstalled.optional(),
  shadowed: PluginShadowed.optional(),
});
export type MachinePluginStateMsg = z.infer<typeof MachinePluginState>;

/** A package directory the daemon could not load, and why. Reported, never silently dropped. */
export const MachinePluginBroken = z.object({
  directory: z.string().min(1).max(4096),
  reason: z.string().min(1).max(2000),
});
export type MachinePluginBrokenMsg = z.infer<typeof MachinePluginBroken>;
```

In `MachinePluginsResult`, after `supportsProjectContext`, add:

```ts
  broken: z.array(MachinePluginBroken).optional(),
  /** Ids with an install in flight (plan 2 fills this; empty until then). */
  installing: z.array(PluginId).optional(),
```

Append after `MachinePluginsResult`:

```ts
/**
 * Read one file of an installed or bundled package: a frame document or the icon. The daemon
 * refuses any `path` the manifest does not name (an entry or the icon) — a package directory is not
 * a file server — and answers with `plugin.asset.chunk` binary frames, 256 KiB each, `seq`-numbered,
 * the last marked `final`, as `fs.readFile` does. A refusal is the out-of-band error event.
 */
export const PluginAssetPath = z.string().regex(/^(?:frame\/[A-Za-z0-9._-]+\.html|icon\.png|icon\.svg)$/);
export const MachinePluginsAssetReadCmd = z.object({
  type: z.literal("machine.plugins.asset.read"),
  machineId: MachineId,
  pluginId: PluginId,
  path: PluginAssetPath,
  requestId: RequestId,
});
export type MachinePluginsAssetReadCmdMsg = z.infer<typeof MachinePluginsAssetReadCmd>;
/** The `BinaryFrameHeader.type` of an asset read's chunks. */
export const PLUGIN_ASSET_CHUNK = "plugin.asset.chunk";
/** The largest package file the daemon will stream. */
export const PLUGIN_ASSET_MAX_BYTES = 64 * 1024 * 1024;
```

In `packages/protocol/src/commands.ts`: import `MachinePluginsAssetReadCmd` beside the other plugin imports, and add `MachinePluginsAssetReadCmd,` to the union in the plugin block (after `MachinePluginsConfigWriteCmd`), with the same "Additive" comment style as its neighbours.

- [ ] **Step 4: Run the protocol tests and the census**

Run: `pnpm --filter @cadre/protocol test`
Expected: `plugins.test.ts` passes. `schema/emit.test.ts` **fails** on the export/`$defs` census — update the two pinned numbers in that test to the new counts it prints. `schema/generated.test.ts` fails until Step 5.

- [ ] **Step 5: Regenerate both layers**

Run: `pnpm --filter @cadre/protocol generate && (cd crates && cargo run -p cadre-protocol --bin generate)`
Then: `pnpm --filter @cadre/protocol test` → all green. Then `cd crates && cargo build -p cadred` → expect **compile errors** in `cadred` (`PluginContributionService` gained fields; `MachinePluginState` gained fields; `MachinePluginsResult` gained fields). Fix them minimally now with `runtime: PluginServiceRuntime::Native, entry: None, methods: None`, `installed: None, shadowed: None`, `broken: None, installing: None` wherever the structs are constructed (grep `MachinePluginState {`, `MachinePluginsResult {`, `PluginContributionService {`). Tasks 5–8 replace those placeholders.

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred plugins` — expected: the manifest-deserialisation tests **fail** because `plugins/*/manifest.json` lack `engines` and `runtime` and use `x.html` entries. Task 2 fixes the manifests; leave these red for now (note it in the commit body).

- [ ] **Step 6: Commit**

```bash
git add packages/protocol crates/cadre-protocol/src/generated.rs crates/cadred
git commit -m "feat(protocol): describe a plugin as an installable package

A manifest now carries engines.cadre, an optional icon, frame/ and
service/ entries, and a service runtime with the method list the generic
router enforces. The roster reports where each plugin came from and which
directories failed to load, and machine.plugins.asset.read streams one
package file. The bundled manifests are converted in the next commit."
```

---

### Task 2: Convert the six bundled manifests to the package format

**Files:**
- Modify: `plugins/asset-studio/manifest.json`, `plugins/ui-studio/manifest.json`, `plugins/godot-play/manifest.json`, `plugins/desktop-pet/manifest.json`, `plugins/3d-previewer/manifest.json`, `plugins/zero-theme/manifest.json`
- Create: `plugins/<dir>/icon.svg` for each of the six (the glyphs currently in `packages/client/src/components/pluginIcon.tsx`)
- Modify: `packages/client/plugin-frames.json`
- Test: `crates/cadred/src/plugins.rs` manifest tests (existing); `packages/client/src/theme/pluginThemes.test.ts` (existing)

- [ ] **Step 1: Edit every manifest**

Common to all six: add `"engines": { "cadre": ">=0.2.0" }` after `version`, and `"icon": "icon.svg"` after it. Then per plugin:

- `asset-studio`: editor `entry` → `"frame/asset-studio.editor.html"`; service gains `"runtime": "native", "entry": "service/service.mjs"`.
- `ui-studio`: editor `entry` → `"frame/ui-studio.editor.html"`; service gains `"runtime": "node", "entry": "service/service.mjs"` and this `methods` array — every name from `crates/cadred/src/ui_studio.rs` `METHODS`, with `access: "write"` for exactly the eleven in `WRITE_METHODS`:

```json
"methods": [
  {"name": "status", "access": "read"},
  {"name": "project.discover", "access": "read"},
  {"name": "scene.list", "access": "read"},
  {"name": "scene.open", "access": "read"},
  {"name": "scene.preview", "access": "read"},
  {"name": "layout.list", "access": "read"},
  {"name": "layout.open", "access": "read"},
  {"name": "layout.head", "access": "read"},
  {"name": "layout.copy", "access": "write"},
  {"name": "layout.copyLocal", "access": "write"},
  {"name": "layout.save", "access": "write"},
  {"name": "layout.rebaseScene", "access": "write"},
  {"name": "layout.importScene", "access": "write"},
  {"name": "asset.list", "access": "read"},
  {"name": "asset.thumbnail", "access": "read"},
  {"name": "design.suggest", "access": "read"},
  {"name": "design.create", "access": "write"},
  {"name": "design.createBlank", "access": "write"},
  {"name": "design.open", "access": "read"},
  {"name": "design.save", "access": "write"},
  {"name": "design.preview", "access": "read"},
  {"name": "design.lint", "access": "read"},
  {"name": "design.export", "access": "write"},
  {"name": "design.verify", "access": "read"},
  {"name": "context.list", "access": "read"},
  {"name": "context.save", "access": "write"},
  {"name": "draft.save", "access": "write"}
]
```

- `godot-play`: editor `entry` → `"frame/godot-play.editor.html"`; service gains `"runtime": "native"` (no entry — its service is Rust).
- `desktop-pet`: widget `entry` → `"frame/desktop-pet.widget.html"`.
- `3d-previewer`: editor `entry` → `"frame/3d-previewer.editor.html"`.
- `zero-theme`: engines + icon only.

- [ ] **Step 2: Create the icon files**

For each plugin, create `plugins/<dir>/icon.svg` containing the path data of the matching `createLucideIcon` glyph in `packages/client/src/components/pluginIcon.tsx` (`StudioCanvas` → asset-studio, `StudioVolume` → 3d-previewer, `StudioInterface` → ui-studio, `StudioPlay` → godot-play, `StudioCompanion` → desktop-pet, `StudioTheme` → zero-theme) as a 24×24 stroked SVG:

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <!-- one <path d="…"/> (or circle/rect) per entry of the lucide node list -->
</svg>
```

Copy the `d` attributes verbatim from the glyph definitions.

- [ ] **Step 3: Re-key `packages/client/plugin-frames.json`**

Replace the file with one entry per **frame document**, keyed by output name, naming the plugin and the contribution it belongs to; plus the loader:

```json
{
  "plugin-frame-loader": { "entry": "plugin-frame-loader.html", "loader": true },
  "asset-studio.editor": { "plugin": "asset-studio", "entry": "asset-studio.html", "package": "@cadre/asset-studio-plugin" },
  "desktop-pet.widget": { "plugin": "desktop-pet", "entry": "desktop-pet.html" },
  "ui-studio.editor": { "plugin": "ui-studio", "entry": "ui-studio.html", "upstream": "ui-studio/client", "package": "@cadre/ui-studio-plugin" },
  "3d-previewer.editor": { "plugin": "3d-previewer", "entry": "3d-previewer.html", "upstream": "pbr-render/client", "bootstrap": ["pbr-render/assets/three.js"], "package": "@cadre/3d-previewer-plugin" },
  "aseprite.editor": { "plugin": "aseprite", "entry": "aseprite.html", "testOnly": true },
  "godot-play.editor": { "plugin": "godot-play", "entry": "godot-play.html" }
}
```

(`plugin-frame-loader.html` and `frameLoader.ts` are created in Task 11; until then the loader entry is inert because nothing builds it yet.)

- [ ] **Step 4: Run the Rust manifest tests and the theme test**

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred plugins::tests`
Expected: the six `include_str!` manifests deserialise again (all `*_is_bundled_*` tests green); `three_d_previewer_is_bundled_disabled_with_one_read_only_editor` fails on `editor.entry == "3d-previewer.html"` — update that assertion to `"frame/3d-previewer.editor.html"`.

Run: `pnpm --filter @cadre/client exec vitest run src/theme/pluginThemes.test.ts src/scenarios`
Expected: green (the scenario roster is hand-written and not yet validated against the schema; Task 15 replaces it with the real manifests).

- [ ] **Step 5: Commit**

```bash
git add plugins/*/manifest.json plugins/*/icon.svg packages/client/plugin-frames.json crates/cadred/src/plugins.rs
git commit -m "feat(desktop): describe the six bundled plugins as packages

Each manifest names its engines range, its icon file, frame/ entries and
a service runtime; UI Studio's method list moves out of ui_studio.rs into
its manifest, which is what the generic router will read."
```

### Task 3: Build packages into `plugins/<dir>/dist/` and ship that directory

**Files:**
- Create: `packages/client/scripts/build-plugin-packages.mjs`
- Modify: `packages/client/vite.plugin.config.ts` (output location + name), `packages/client/scripts/build-plugin-frames.mjs` (becomes a thin wrapper, or delete and update importers), `packages/client/scripts/plugin-frame-csp.mjs`, `packages/client/scripts/tauri.mjs`, `packages/client/scripts/pack-sidecar.mjs`, `packages/client/vite.config.ts`, `packages/client/package.json`, `packages/client/src-tauri/tauri.conf.json`, `packages/client/src-tauri/src/paths.rs`, `.gitignore`
- Test: `packages/client/src-tauri/src/paths.rs` unit tests; a `node --test` for the build script's manifest walk (`packages/client/scripts/build-plugin-packages.test.mjs`)

- [ ] **Step 1: Write the failing test for the package walk**

Create `packages/client/scripts/build-plugin-packages.test.mjs`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listPackages, frameOutputs } from "./build-plugin-packages.mjs";

test("listPackages finds every plugins/<dir>/manifest.json and skips directories without one", () => {
  const root = mkdtempSync(join(tmpdir(), "cadre-pkg-"));
  mkdirSync(join(root, "a")); writeFileSync(join(root, "a", "manifest.json"), JSON.stringify({ id: "a", contributions: [] }));
  mkdirSync(join(root, "frame-runtime")); writeFileSync(join(root, "frame-runtime", "index.ts"), "");
  mkdirSync(join(root, "leftover")); mkdirSync(join(root, "leftover", "node_modules"));
  assert.deepEqual(listPackages(root).map((p) => p.id), ["a"]);
});

test("frameOutputs maps each editor/widget contribution to the plugin-frames.json entry that builds it", () => {
  const frames = { "a.editor": { plugin: "a", entry: "a.html" }, "loader": { entry: "l.html", loader: true } };
  const manifest = { id: "a", contributions: [
    { kind: "editor", id: "a.editor", entry: "frame/a.editor.html" },
    { kind: "service", id: "a.service", runtime: "native" },
  ] };
  assert.deepEqual(frameOutputs(manifest, frames), [{ name: "a.editor", entry: "a.html", spec: frames["a.editor"], out: "frame/a.editor.html" }]);
  assert.throws(() => frameOutputs({ id: "a", contributions: [{ kind: "editor", id: "a.other", entry: "frame/a.other.html" }] }, frames), /no plugin-frames\.json entry builds a\.other/);
});
```

Run: `node --test packages/client/scripts/build-plugin-packages.test.mjs` → FAIL (module not found).

- [ ] **Step 2: Write `build-plugin-packages.mjs`**

```js
#!/usr/bin/env node
// Build every plugin under `plugins/` into its package directory, `plugins/<dir>/dist/`:
//
//   manifest.json                copied
//   icon.svg | icon.png          copied when the manifest names one
//   frame/<contribution>.html    one `vite build -c vite.plugin.config.ts` per editor/widget
//                                contribution (Rollup allows `inlineDynamicImports` for one input)
//   service/…                    the service files, the shared IPC helper, and a hoisted --prod
//                                node_modules for `--target` (the host by default)
//
// `dist/` is what the dev daemon reads (`crates/cadred/src/plugins/packages.rs` walks up to the
// checkout's `plugins/*/dist`), what `pack-sidecar.mjs` copies into the app's `plugin-bundles/`,
// and what `cadre plugin pack` archives. One layout, three consumers.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPnpmSync } from "./pnpm-command.mjs";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGINS_ROOT = resolve(PACKAGE_DIR, "../../plugins");
export const FRAMES = JSON.parse(readFileSync(resolve(PACKAGE_DIR, "plugin-frames.json"), "utf8"));
const IPC_HELPER = resolve(PLUGINS_ROOT, "frame-runtime/service-ipc.mjs");

/** Every service's files beyond its entry, and what its node_modules must hold to run. */
const SERVICES = {
  "asset-studio": {
    files: ["service.mjs", "storage.mjs", "workspace.mjs", "images.mjs", "pixel/ase-codec.js", "pixel/editor.js", "pixel/LICENSE"],
    required: (arch) => [join("node_modules", "@img", arch.sharp), join("node_modules", "saxes", "saxes.js")],
  },
  "ui-studio": {
    files: ["service.mjs"],
    required: () => [join("node_modules", "ui-studio", "godot", "worker.gd"), join("node_modules", "pngjs", "package.json")],
  },
};

/** `{ id, dir, manifest }` for every `plugins/<dir>/manifest.json`. */
export function listPackages(root = PLUGINS_ROOT) {
  return readdirSync(root).sort().flatMap((name) => {
    const dir = join(root, name);
    const manifestPath = join(dir, "manifest.json");
    if (!statSync(dir).isDirectory() || !existsSync(manifestPath)) return [];
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    return [{ id: manifest.id, dir, manifest }];
  });
}

/** Which `plugin-frames.json` entry builds each editor/widget contribution, and where it lands. */
export function frameOutputs(manifest, frames = FRAMES) {
  return manifest.contributions.filter((c) => c.kind === "editor" || c.kind === "widget").map((c) => {
    const spec = frames[c.id];
    if (spec === undefined || spec.plugin !== manifest.id) throw new Error(`no plugin-frames.json entry builds ${c.id}`);
    return { name: c.id, entry: spec.entry, spec, out: c.entry };
  });
}

export function pnpmArchitecture(tripleName) {
  const os = tripleName.includes("windows") ? "win32" : tripleName.includes("darwin") ? "darwin" : "linux";
  const cpu = tripleName.startsWith("aarch64") ? "arm64" : "x64";
  return { os, cpu, sharp: `sharp-${os}-${cpu}` };
}

function run(argv, opts) {
  const result = spawnPnpmSync(argv, { stdio: "inherit", ...opts });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`${argv.join(" ")} exited ${result.status}`);
}

export function buildFrame(name, spec, outDir, outFile) {
  run(["exec", "vite", "build", "-c", "vite.plugin.config.ts"], {
    cwd: PACKAGE_DIR,
    env: { ...process.env, CADRE_PLUGIN_FRAME: name, CADRE_PLUGIN_FRAME_OUT: outDir, CADRE_PLUGIN_FRAME_FILE: outFile },
  });
}

/** The loader frame the app itself ships, into `dist-plugin/` where the CSP script hashes it. */
export function buildLoaderFrame() {
  const [name, spec] = Object.entries(FRAMES).find(([, s]) => s.loader === true);
  const outDir = resolve(PACKAGE_DIR, "dist-plugin");
  rmSync(outDir, { recursive: true, force: true });
  buildFrame(name, spec, outDir, `${name}.html`);
}

export function buildPackage({ id, dir, manifest }, triple) {
  const dist = join(dir, "dist");
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  cpSync(join(dir, "manifest.json"), join(dist, "manifest.json"));
  if (manifest.icon) cpSync(join(dir, manifest.icon), join(dist, manifest.icon));
  for (const frame of frameOutputs(manifest)) {
    if (frame.spec.testOnly && process.env.CADRE_PLUGIN_TEST_FRAMES !== "1") continue;
    buildFrame(frame.name, frame.spec, join(dist, "frame"), frame.out.replace(/^frame\//, ""));
  }
  const service = manifest.contributions.find((c) => c.kind === "service" && c.entry !== undefined);
  if (service) buildService(id, dir, dist, service, triple);
  console.log(`[cadre] plugin package built: ${id} -> ${dist}`);
}

function buildService(id, dir, dist, service, triple) {
  const table = SERVICES[id];
  if (table === undefined) throw new Error(`${id} declares a service entry but scripts/build-plugin-packages.mjs lists no files for it`);
  const arch = pnpmArchitecture(triple);
  const out = join(dist, "service");
  mkdirSync(join(out, "vendor"), { recursive: true });
  for (const file of table.files) cpSync(join(dir, file), join(out, file));
  cpSync(IPC_HELPER, join(out, "cadre-ipc.mjs"));
  const vendor = join(dir, "vendor");
  if (existsSync(vendor)) for (const tarball of readdirSync(vendor)) cpSync(join(vendor, tarball), join(out, "vendor", tarball));
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const dependencies = Object.fromEntries(Object.entries(pkg.dependencies ?? {}).filter(([, spec]) => !String(spec).startsWith("workspace:")));
  writeFileSync(join(out, "package.json"), JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: "module", dependencies }, null, 2));
  run([
    "install", "--prod", "--ignore-workspace", "--prefer-offline",
    "--config.node-linker=hoisted", "--config.auto-install-peers=false", "--config.strict-peer-dependencies=false",
    `--config.supportedArchitectures.os=${arch.os}`, `--config.supportedArchitectures.cpu=${arch.cpu}`,
  ], { cwd: out, env: { ...process.env, CI: "true" } });
  rmSync(join(out, "node_modules", ".bin"), { recursive: true, force: true });
  rmSync(join(out, "pnpm-lock.yaml"), { force: true });
  const expected = [service.entry.replace(/^service\//, ""), "cadre-ipc.mjs", ...table.required(arch)];
  for (const required of expected) {
    if (!existsSync(join(out, required))) throw new Error(`plugin package ${id} is missing ${required}; it would not run on ${triple}`);
  }
}

import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

export function hostTriple() {
  const line = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).split(/\r?\n/).find((l) => l.startsWith("host:"));
  if (!line) throw new Error("rustc -vV printed no host line");
  return line.slice("host:".length).trim();
}

export function buildPluginPackages(triple = process.env.TAURI_ENV_TARGET_TRIPLE ?? hostTriple()) {
  buildLoaderFrame();
  for (const pkg of listPackages()) buildPackage(pkg, triple);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv.indexOf("--target");
  buildPluginPackages(target >= 0 ? process.argv[target + 1] : undefined);
}
```

Move the two `import`s that appear mid-file to the top with the others (the listing shows them late only for reading order). Run the unit test again → PASS.

- [ ] **Step 3: Make `vite.plugin.config.ts` honour the output location**

In `packages/client/vite.plugin.config.ts`:
- `const FRAME = process.env.CADRE_PLUGIN_FRAME ?? "plugin-frame-loader";`
- `const OUT_DIR = process.env.CADRE_PLUGIN_FRAME_OUT ?? resolve(__dirname, "dist-plugin");`
- `const OUT_FILE = process.env.CADRE_PLUGIN_FRAME_FILE ?? \`${FRAME}.html\`;`
- In `closeBundle`, `const outDir = OUT_DIR;` and the page is `join(outDir, spec.entry)`; after assembling, write to `join(outDir, OUT_FILE)` and remove the original `spec.entry` file when the names differ.
- `build.outDir: OUT_DIR`.
- The `singleFile` plugin's `/assets/` checks stay exactly as they are.
- The rollup `input` key stays `FRAME` with `resolve(__dirname, spec.entry)`.

- [ ] **Step 4: Point the CSP hash at the loader only**

`packages/client/scripts/plugin-frame-csp.mjs`: `pluginFrameFiles()` returns `[resolve(PLUGIN_FRAME_DIR, "plugin-frame-loader.html")]` when it exists, else `[]`; delete the `aseprite.html` exclusion and `PLUGIN_FRAME_FILE`. Update the header comment: "the only frame this policy hashes is the loader; package frames run through it as `blob:` modules (spec 2026-09-08 §3.3)". `shippedCsp()`'s "no plugin frame is built" message becomes "the plugin frame loader is not built; run `node scripts/build-plugin-packages.mjs`".

`packages/client/src-tauri/tauri.conf.json` line 23: change `script-src 'self' 'wasm-unsafe-eval'` to `script-src 'self' 'wasm-unsafe-eval' blob:`.

`packages/client/scripts/tauri.mjs`: replace `import { buildPluginFrames } from "./build-plugin-frames.mjs"` with `import { buildPluginPackages } from "./build-plugin-packages.mjs"` and the call likewise.

`packages/client/scripts/build-plugin-frames.mjs`: delete it. `grep -rn build-plugin-frames packages/client --include=*.ts --include=*.mjs --include=*.json -l` lists every importer; point each at `build-plugin-packages.mjs` (`vite.config.ts`'s hint string included).

- [ ] **Step 5: `pack-sidecar.mjs` copies package dists**

Replace `SERVICE_PLUGINS`, `pnpmArchitecture`, `packPlugin` and the loop over them with:

```js
import { listPackages, pnpmArchitecture } from "./build-plugin-packages.mjs";

/** Every built package into `src-tauri/plugin-bundles/<id>/`, which `tauri.conf.json` bundles whole. */
function packPlugins(tripleName) {
  const root = resolve(PACKAGE_DIR, "src-tauri", "plugin-bundles");
  rmSync(root, { recursive: true, force: true });
  for (const { id, dir, manifest } of listPackages()) {
    const dist = join(dir, "dist");
    if (!existsSync(join(dist, "manifest.json"))) throw new Error(`${id} is not built; run scripts/build-plugin-packages.mjs --target ${tripleName}`);
    cpSync(dist, join(root, id), { recursive: true });
    for (const c of manifest.contributions) {
      if ((c.kind === "editor" || c.kind === "widget") && !existsSync(join(root, id, c.entry))) throw new Error(`${id}: ${c.entry} was not built`);
    }
    console.log(`plugin packaged: ${id}`);
  }
}
```

and call `packPlugins(triple)` where the old loop ran. The build for a cross target must have run `build-plugin-packages.mjs --target <triple>` first (the `tauri.mjs` wrapper passes `TAURI_ENV_TARGET_TRIPLE` through, which `buildPluginPackages` reads).

`packages/client/src-tauri/tauri.conf.json` resources: replace the two entries with `"plugin-bundles/": "plugin-bundles/"`.

- [ ] **Step 6: The Tauri shell recognises a bundle by its manifests**

`packages/client/src-tauri/src/paths.rs`: delete `PLUGIN_BUNDLE_IDS`; `resolve_plugin_bundle` becomes

```rust
/// The packaged plugin bundles: `<resources>/plugin-bundles`, when at least one package's
/// `manifest.json` is there. `None` in dev (the daemon reads the checkout's `plugins/*/dist`) and
/// when no package is present.
pub fn resolve_plugin_bundle(
    is_dev: bool,
    resource_dir: Option<&Path>,
    has_manifest: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    if is_dev {
        return None;
    }
    let root = without_verbatim_prefix(resource_dir?).join(PLUGIN_BUNDLES_DIR);
    has_manifest(&root).then_some(root)
}
```

and the caller in `main.rs` passes `&|root| std::fs::read_dir(root).map(|d| d.flatten().any(|e| e.path().join("manifest.json").is_file())).unwrap_or(false)`. Update the existing unit tests in `paths.rs` for `resolve_plugin_bundle` to the new predicate (they currently fake `exists` on `<id>/service.mjs`).

Run: `cd packages/client/src-tauri && cargo test paths` → PASS.

- [ ] **Step 7: Vite serves package frames for the scenario harness**

`packages/client/vite.config.ts` `cadre-plugin-frames` plugin: replace `PLUGIN_FRAMES` (the `/plugin-frames/<name>.html` map) with a resolver over `plugins/*/dist`:

```ts
const PLUGINS_ROOT = resolve(__dirname, "../../plugins");
/** `/plugin-frames/<pluginId>/<path>` → `plugins/<dir>/dist/<path>`, for the scenario harness only: the app reads frames from the daemon. */
function packageFile(url: string): string | undefined {
  const match = /^\/plugin-frames\/([a-z0-9.-]+)\/((?:frame\/[A-Za-z0-9._-]+\.html)|icon\.svg|icon\.png)$/.exec(url);
  if (!match) return undefined;
  const dir = readdirSync(PLUGINS_ROOT).find((name) => {
    const manifest = resolve(PLUGINS_ROOT, name, "dist", "manifest.json");
    return existsSync(manifest) && (JSON.parse(readFileSync(manifest, "utf8")) as { id: string }).id === match[1];
  });
  return dir === undefined ? undefined : resolve(PLUGINS_ROOT, dir, "dist", match[2]!);
}
```

`configureServer` serves `packageFile(req.url)` (content-type by extension: html, svg → `image/svg+xml`, png), 404 with `PLUGIN_FRAME_HINT` when unbuilt. `generateBundle` emits every `plugins/*/dist/{manifest.json,icon.*,frame/*.html}` under `dist/plugin-frames/<id>/…` (skip `testOnly` frames unless `CADRE_PLUGIN_TEST_FRAMES=1`), throwing when a package listed by `listPackages()` has no `dist/manifest.json`. Keep the `pixel-engine-LICENSE.txt` emit.

`packages/client/package.json`: `"build": "tsc -b && node scripts/build-plugin-packages.mjs && vite build"`.

`.gitignore`: add `plugins/*/dist/`.

- [ ] **Step 8: Build everything once**

Run: `node packages/client/scripts/build-plugin-packages.mjs`
Expected: `plugin-frame-loader` fails to build (no entry yet — Task 11). Temporarily create `packages/client/plugin-frame-loader.html` with the loader's final markup from Task 11 Step 2 now, so this build completes; Task 11 fills in `frameLoader.ts`. Then: six `plugin package built:` lines; `plugins/asset-studio/dist/service/node_modules/@img/sharp-<os>-<cpu>` exists; `plugins/ui-studio/dist/frame/ui-studio.editor.html` exists.

Run: `pnpm --filter @cadre/client build` → green; `dist/plugin-frames/asset-studio/frame/asset-studio.editor.html` exists.

- [ ] **Step 9: Commit**

```bash
git add -A packages/client/scripts packages/client/vite.plugin.config.ts packages/client/vite.config.ts packages/client/package.json packages/client/src-tauri/tauri.conf.json packages/client/src-tauri/src/paths.rs packages/client/src-tauri/src/main.rs packages/client/plugin-frame-loader.html .gitignore
git commit -m "build(desktop): build each plugin into its package directory

plugins/<dir>/dist/ holds manifest, icon, frame documents and the
service with its hoisted node_modules; pack-sidecar copies the whole
directory and the Tauri shell recognises a bundle by its manifests. The
CSP hashes only the loader frame and admits blob: module imports."
```

---

### Task 4: Daemon paths for the installed root and its index

**Files:**
- Modify: `crates/cadred/src/paths.rs` (after `plugin_secrets_path`)
- Test: same file, `mod tests`

- [ ] **Step 1: Write the failing tests**

Add to `paths.rs`'s test module:

```rust
#[test]
fn installed_plugins_index_round_trips_and_a_missing_file_is_empty() {
    let dir = std::env::temp_dir().join(format!("cadre-plugins-index-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    assert!(read_installed_plugins(&dir).plugins.is_empty());
    let mut index = InstalledPlugins::default();
    index.plugins.insert("a".into(), InstalledPluginRecord {
        version: "1.2.3".into(), source: "path".into(), url: None, sha256: None,
        installed_at: "2026-09-08T00:00:00Z".into(), platform: "any".into(),
    });
    write_installed_plugins(&dir, &index).unwrap();
    assert_eq!(read_installed_plugins(&dir), index);
    assert_eq!(installed_plugins_index_path(&dir), plugins_dir(&dir).join("installed.json"));
    assert_eq!(plugin_package_dir(&dir, "a", "1.2.3"), plugins_dir(&dir).join("a").join("1.2.3"));
    std::fs::write(installed_plugins_index_path(&dir), "{").unwrap();
    assert!(read_installed_plugins(&dir).plugins.is_empty(), "an unreadable index is empty, not fatal");
    assert!(write_installed_plugins(&dir, &index).is_err(), "and a writer refuses to overwrite it");
}
```

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred installed_plugins_index` → compile error.

- [ ] **Step 2: Implement**

```rust
/// `<state_dir>/plugins/` -- installed packages, one `<id>/<version>/` directory each, beside the
/// `plugins.json` enable set (a file) that predates it. `plugin_config_path`'s `<id>.json` files
/// stay in the state dir root: a package's settings outlive its versions.
#[must_use]
pub fn plugins_dir(state_dir: &Path) -> PathBuf {
    state_dir.join("plugins")
}

#[must_use]
pub fn installed_plugins_index_path(state_dir: &Path) -> PathBuf {
    plugins_dir(state_dir).join("installed.json")
}

#[must_use]
pub fn plugin_package_dir(state_dir: &Path, plugin_id: &str, version: &str) -> PathBuf {
    plugins_dir(state_dir).join(plugin_id).join(version)
}

/// One installed package: what `MachinePluginState.installed` reports.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginRecord {
    pub version: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub installed_at: String,
    pub platform: String,
}

/// `installed.json`: every installed package by id. The directory is the truth about *what is on
/// disk*; this file is the truth about *where it came from*, which a directory cannot say.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct InstalledPlugins {
    #[serde(default)]
    pub plugins: std::collections::BTreeMap<String, InstalledPluginRecord>,
}

/// Tolerant, like every optional-file reader here: missing or unparseable is empty.
#[must_use]
pub fn read_installed_plugins(state_dir: &Path) -> InstalledPlugins {
    std::fs::read_to_string(installed_plugins_index_path(state_dir))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Strict, like every writer here: refuses to overwrite an unparseable file, scratch + rename,
/// under the plugin write lock.
pub fn write_installed_plugins(state_dir: &Path, index: &InstalledPlugins) -> std::io::Result<()> {
    let _guard = lock_plugin_writes(state_dir)?;
    let path = installed_plugins_index_path(state_dir);
    read_plugin_json::<InstalledPlugins>(&path)?;
    publish_json(&path, index, false)
}
```

Run the test → PASS.

- [ ] **Step 3: Commit**

```bash
git add crates/cadred/src/paths.rs
git commit -m "feat(cadred): add the installed-plugins root and its index

~/.cadre/plugins/<id>/<version>/ and installed.json, read tolerantly and
written strictly like every other document in the state directory."
```

### Task 5: The roster loader — `crates/cadred/src/plugins/packages.rs`

Turns `plugins.rs` into a directory module first (`git mv crates/cadred/src/plugins.rs crates/cadred/src/plugins/mod.rs`), then adds the loader beside it.

**Files:**
- Move: `crates/cadred/src/plugins.rs` → `crates/cadred/src/plugins/mod.rs`
- Create: `crates/cadred/src/plugins/packages.rs`
- Modify: `crates/cadred/Cargo.toml` — add `semver = "1"` under `[dependencies]`; move `zip` out of `[target.'cfg(windows)']` into plain `[dependencies]` (Task 8 of plan 2 unpacks zips on every platform; moving it now keeps one dependency edit)
- Test: `packages.rs` `mod tests`

- [ ] **Step 1: Move the module and add the dependency**

```bash
git mv crates/cadred/src/plugins.rs crates/cadred/src/plugins/mod.rs
```

Add `pub mod packages;` at the top of `mod.rs` (after the `use` block). Add `semver = "1"` to `crates/cadred/Cargo.toml`. `cargo build -p cadred` still green.

- [ ] **Step 2: Write the failing tests**

At the bottom of the new `packages.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cadred-packages-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A minimal editor package: manifest, icon, one frame document.
    fn write_package(dir: &Path, id: &str, version: &str, engines: &str, with_frame: bool) {
        std::fs::create_dir_all(dir.join("frame")).unwrap();
        std::fs::write(dir.join("manifest.json"), format!(r#"{{
            "id": "{id}", "name": "Pkg {id}", "version": "{version}", "engines": {{ "cadre": "{engines}" }},
            "icon": "icon.svg", "permissions": [],
            "contributions": [{{ "kind": "editor", "id": "{id}.editor", "title": "E", "entry": "frame/{id}.editor.html" }}]
        }}"#)).unwrap();
        std::fs::write(dir.join("icon.svg"), "<svg/>").unwrap();
        if with_frame {
            std::fs::write(dir.join("frame").join(format!("{id}.editor.html")), "<html><script type=\"module\">1</script></html>").unwrap();
        }
    }

    fn version() -> semver::Version { semver::Version::parse("0.2.0").unwrap() }

    #[test]
    fn bundled_and_installed_roots_are_both_loaded_and_installed_shadows_bundled() {
        let root = temp("shadow");
        let bundled = root.join("bundled");
        let state = root.join("state");
        write_package(&bundled.join("a"), "a", "1.0.0", ">=0.1.0", true);
        write_package(&bundled.join("b"), "b", "1.0.0", ">=0.1.0", true);
        write_package(&crate::paths::plugin_package_dir(&state, "a", "2.0.0"), "a", "2.0.0", ">=0.1.0", true);
        let mut index = crate::paths::InstalledPlugins::default();
        index.plugins.insert("a".into(), crate::paths::InstalledPluginRecord {
            version: "2.0.0".into(), source: "path".into(), url: None, sha256: None, installed_at: "t".into(), platform: "any".into(),
        });
        crate::paths::write_installed_plugins(&state, &index).unwrap();

        let roster = load_roster(&PackageRoots { bundled: Some(bundled.clone()), state_dir: state.clone() }, &version());
        assert!(roster.broken.is_empty(), "{:?}", roster.broken);
        let a = roster.packages.get("a").unwrap();
        assert_eq!(a.manifest.version, "2.0.0");
        assert_eq!(a.installed.source, "path");
        assert_eq!(a.shadowed.as_deref(), Some("1.0.0"));
        assert_eq!(a.dir, crate::paths::plugin_package_dir(&state, "a", "2.0.0"));
        let b = roster.packages.get("b").unwrap();
        assert_eq!(b.installed.source, "bundled");
        assert!(b.shadowed.is_none());
        assert_eq!(b.dir, bundled.join("b"));
    }

    #[test]
    fn a_missing_named_file_a_bad_manifest_and_an_unmet_engine_are_reported_not_dropped() {
        let root = temp("broken");
        let bundled = root.join("bundled");
        write_package(&bundled.join("noframe"), "noframe", "1.0.0", ">=0.1.0", false);
        write_package(&bundled.join("future"), "future", "1.0.0", ">=9.0.0", true);
        std::fs::create_dir_all(bundled.join("garbage")).unwrap();
        std::fs::write(bundled.join("garbage").join("manifest.json"), "{ not json").unwrap();
        std::fs::create_dir_all(bundled.join("nomanifest")).unwrap();
        let roster = load_roster(&PackageRoots { bundled: Some(bundled.clone()), state_dir: root.join("state") }, &version());
        assert!(roster.packages.is_empty());
        let reasons: std::collections::BTreeMap<String, String> = roster.broken.iter()
            .map(|b| (Path::new(&b.directory).file_name().unwrap().to_string_lossy().into_owned(), b.reason.clone())).collect();
        assert!(reasons["noframe"].contains("frame/noframe.editor.html"), "{reasons:?}");
        assert!(reasons["future"].contains(">=9.0.0"), "{reasons:?}");
        assert!(reasons["garbage"].contains("manifest.json"), "{reasons:?}");
        assert!(!reasons.contains_key("nomanifest"), "a directory with no manifest is not a package and not an error");
    }

    #[test]
    fn a_native_service_needs_a_router_and_a_node_service_needs_an_entry_file() {
        let root = temp("services");
        let bundled = root.join("bundled");
        let dir = bundled.join("svc");
        std::fs::create_dir_all(dir.join("service")).unwrap();
        std::fs::write(dir.join("manifest.json"), r#"{
            "id": "svc", "name": "S", "version": "1.0.0", "engines": { "cadre": "*" }, "permissions": [],
            "contributions": [{ "kind": "service", "id": "svc.service", "name": "S", "runtime": "node",
                "entry": "service/service.mjs", "methods": [{ "name": "status", "access": "read" }] }]
        }"#).unwrap();
        let roots = PackageRoots { bundled: Some(bundled.clone()), state_dir: root.join("state") };
        let missing = load_roster(&roots, &version());
        assert!(missing.broken[0].reason.contains("service/service.mjs"), "{:?}", missing.broken);
        std::fs::write(dir.join("service").join("service.mjs"), "").unwrap();
        let loaded = load_roster(&roots, &version());
        let entry = loaded.packages["svc"].service_entry().unwrap();
        assert_eq!(entry.script, dir.join("service").join("service.mjs"));
        assert_eq!(entry.cwd, dir.join("service"));
        // A native runtime is validated against the compiled router list at install (plan 2) and
        // tolerated at load: a bundled native plugin with no router is a composition bug reported
        // by the call path ("This machine cannot run X"), not a broken package.
    }

    #[test]
    fn the_checkout_layout_prefers_dist_over_the_source_directory() {
        let root = temp("checkout");
        let plugins = root.join("plugins");
        write_package(&plugins.join("x"), "x", "1.0.0", "*", false);
        write_package(&plugins.join("x").join("dist"), "x", "1.0.0", "*", true);
        let dirs = bundled_package_dirs(&plugins);
        assert_eq!(dirs, vec![plugins.join("x").join("dist")]);
    }

    #[test]
    fn the_real_bundled_manifests_load_through_the_generated_type() {
        // The checkout's `plugins/*/manifest.json`, source layout: proves each deserialises, which is
        // what the include_str! constants used to prove at compile time.
        let plugins = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins");
        let mut ids = Vec::new();
        for entry in std::fs::read_dir(&plugins).unwrap().flatten() {
            let manifest = entry.path().join("manifest.json");
            if !manifest.is_file() { continue; }
            let parsed = read_manifest(&manifest).unwrap_or_else(|e| panic!("{}: {e}", manifest.display()));
            ids.push(parsed.id);
        }
        ids.sort();
        assert_eq!(ids, ["3d-previewer", "asset-studio", "desktop-pet", "godot-play", "ui-studio", "zero-theme"]);
    }
}
```

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred plugins::packages` → compile errors.

- [ ] **Step 3: Implement `packages.rs`**

```rust
//! Where plugins come from: package directories, under two roots.
//!
//! A **package** is a directory with a `manifest.json` at its root and the files the manifest
//! names beside it (`frame/<contribution>.html`, `service/<entry>.mjs`, `icon.*`). The **bundled
//! root** is what the app ships (`CADRE_PLUGIN_ROOT`, or the checkout's `plugins/*/dist`); the
//! **installed root** is `<state_dir>/plugins/<id>/<version>/` (`crate::paths::plugins_dir`). One
//! loader reads both, so the six bundled plugins exercise the same code as a download.
//!
//! An installed id **shadows** a bundled one whatever the versions: the person chose it. A
//! directory that fails to load is reported in the roster's `broken` list with its reason rather
//! than dropped, so a person can see why a plugin is missing and remove it.
//!
//! Spec: docs/superpowers/specs/2026-09-08-plugin-packages-design.md §2.1.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use cadre_protocol::generated::{MachinePluginBroken, PluginContribution, PluginManifest};

/// The two roots the roster is read from.
#[derive(Clone, Debug)]
pub struct PackageRoots {
    /// The app's packages; `None` under a bare `cadre up` with no checkout in reach.
    pub bundled: Option<PathBuf>,
    pub state_dir: PathBuf,
}

impl PackageRoots {
    /// The production roots: `CADRE_PLUGIN_ROOT`, else the checkout's `plugins/` found by walking
    /// up from the binary and then the cwd (the walk `asset_studio::supervisor` used to do for one
    /// `service.mjs`), else no bundled root.
    #[must_use]
    pub fn discover(state_dir: impl Into<PathBuf>) -> Self {
        Self { bundled: discover_bundled_root(), state_dir: state_dir.into() }
    }
}

fn discover_bundled_root() -> Option<PathBuf> {
    if let Some(root) = std::env::var_os("CADRE_PLUGIN_ROOT") {
        return Some(PathBuf::from(root));
    }
    let exe = std::env::current_exe().unwrap_or_default();
    if let Some(bin) = exe.parent() {
        for root in [bin.join("../Resources/plugin-bundles"), bin.join("plugin-bundles")] {
            if root.is_dir() { return Some(root); }
        }
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    exe.ancestors().skip(1).take(6).chain(cwd.ancestors().take(3))
        .map(|root| root.join("plugins"))
        .find(|candidate| candidate.join("frame-runtime").is_dir())
}

/// Where a service child runs: its script, and the directory bare imports resolve against.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceEntry {
    pub script: PathBuf,
    pub cwd: PathBuf,
}

/// One loaded package.
#[derive(Clone, Debug)]
pub struct LoadedPackage {
    pub manifest: PluginManifest,
    pub dir: PathBuf,
    pub installed: crate::paths::InstalledPluginRecord,
    /// The bundled version this installed package hides, when there is one.
    pub shadowed: Option<String>,
}

impl LoadedPackage {
    /// The service contribution's entry, when the manifest names one (a `node` service always
    /// does; a `native` one may, when its router supervises a Node child).
    #[must_use]
    pub fn service_entry(&self) -> Option<ServiceEntry> {
        self.manifest.contributions.iter().find_map(|c| match c {
            PluginContribution::PluginContributionService(service) => service.entry.as_ref().map(|entry| {
                let script = self.dir.join(entry);
                ServiceEntry { cwd: script.parent().map(Path::to_path_buf).unwrap_or_else(|| self.dir.clone()), script }
            }),
            _ => None,
        })
    }

    /// Every package-relative path `machine.plugins.asset.read` may serve: the entries and the icon.
    #[must_use]
    pub fn readable_paths(&self) -> Vec<String> {
        let mut paths: Vec<String> = self.manifest.contributions.iter().filter_map(|c| match c {
            PluginContribution::PluginContributionEditor(e) => Some(e.entry.clone()),
            PluginContribution::PluginContributionWidget(w) => Some(w.entry.clone()),
            _ => None,
        }).collect();
        if let Some(icon) = &self.manifest.icon { paths.push(icon.to_string()); }
        paths
    }
}

#[derive(Clone, Debug, Default)]
pub struct Roster {
    pub packages: BTreeMap<String, LoadedPackage>,
    pub broken: Vec<MachinePluginBroken>,
}

/// Read and parse one `manifest.json`.
pub fn read_manifest(path: &Path) -> Result<PluginManifest, String> {
    let raw = std::fs::read_to_string(path).map_err(|e| format!("manifest.json could not be read: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("manifest.json is not a plugin manifest: {e}"))
}

/// Every file the manifest names must exist. The reason names the first missing one.
pub fn validate_package(dir: &Path, manifest: &PluginManifest) -> Result<(), String> {
    let mut required: Vec<String> = Vec::new();
    if let Some(icon) = &manifest.icon { required.push(icon.to_string()); }
    for contribution in &manifest.contributions {
        match contribution {
            PluginContribution::PluginContributionEditor(e) => required.push(e.entry.clone()),
            PluginContribution::PluginContributionWidget(w) => required.push(w.entry.clone()),
            PluginContribution::PluginContributionService(s) => { if let Some(entry) = &s.entry { required.push(entry.clone()); } }
            PluginContribution::PluginContributionTheme(_) => {}
        }
    }
    for relative in required {
        if !dir.join(&relative).is_file() {
            return Err(format!("{relative} is missing from the package"));
        }
    }
    Ok(())
}

/// Does `engines.cadre` admit this daemon?
pub fn engine_admits(manifest: &PluginManifest, daemon: &semver::Version) -> Result<(), String> {
    let range = semver::VersionReq::parse(&manifest.engines.cadre)
        .map_err(|e| format!("engines.cadre \"{}\" is not a semver range: {e}", manifest.engines.cadre))?;
    if range.matches(daemon) { Ok(()) } else {
        Err(format!("needs CADRE {} and this daemon is {daemon}", manifest.engines.cadre))
    }
}

/// The package directories under a bundled root: `<root>/<dir>/dist` when a checkout's plugin has
/// been built, else `<root>/<dir>` itself. Sorted, so the roster is the same whatever the disk order.
#[must_use]
pub fn bundled_package_dirs(root: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else { return Vec::new() };
    let mut dirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()).filter_map(|dir| {
        let dist = dir.join("dist");
        if dist.join("manifest.json").is_file() { Some(dist) }
        else if dir.join("manifest.json").is_file() { Some(dir) }
        else { None }
    }).collect();
    dirs.sort();
    dirs
}

fn load_one(dir: &Path, daemon: &semver::Version) -> Result<PluginManifest, String> {
    let manifest = read_manifest(&dir.join("manifest.json"))?;
    engine_admits(&manifest, daemon)?;
    validate_package(dir, &manifest)?;
    Ok(manifest)
}

fn bundled_record(manifest: &PluginManifest) -> crate::paths::InstalledPluginRecord {
    crate::paths::InstalledPluginRecord {
        version: manifest.version.clone(), source: "bundled".to_string(), url: None, sha256: None,
        installed_at: String::new(), platform: "any".to_string(),
    }
}

/// Read both roots. Installed packages are those `installed.json` records whose directory exists;
/// a record with no directory, or a directory with no record, is reported broken.
#[must_use]
pub fn load_roster(roots: &PackageRoots, daemon: &semver::Version) -> Roster {
    let mut roster = Roster::default();
    let mut bundled_versions: BTreeMap<String, String> = BTreeMap::new();
    if let Some(root) = &roots.bundled {
        for dir in bundled_package_dirs(root) {
            match load_one(&dir, daemon) {
                Ok(manifest) => {
                    bundled_versions.insert(manifest.id.clone(), manifest.version.clone());
                    let installed = bundled_record(&manifest);
                    roster.packages.insert(manifest.id.clone(), LoadedPackage { manifest, dir, installed, shadowed: None });
                }
                Err(reason) => roster.broken.push(MachinePluginBroken { directory: dir.display().to_string(), reason }),
            }
        }
    }
    let index = crate::paths::read_installed_plugins(&roots.state_dir);
    for (id, record) in index.plugins {
        let dir = crate::paths::plugin_package_dir(&roots.state_dir, &id, &record.version);
        match load_one(&dir, daemon) {
            Ok(manifest) if manifest.id == id && manifest.version == record.version => {
                let shadowed = bundled_versions.get(&id).cloned();
                roster.packages.insert(id, LoadedPackage { manifest, dir, installed: record, shadowed });
            }
            Ok(manifest) => roster.broken.push(MachinePluginBroken {
                directory: dir.display().to_string(),
                reason: format!("installed.json says {id} {} but the package is {} {}", record.version, manifest.id, manifest.version),
            }),
            Err(reason) => roster.broken.push(MachinePluginBroken { directory: dir.display().to_string(), reason }),
        }
    }
    roster
}

/// This daemon's version, as `engines.cadre` ranges are matched against.
#[must_use]
pub fn daemon_version() -> semver::Version {
    semver::Version::parse(env!("CARGO_PKG_VERSION")).expect("CARGO_PKG_VERSION is semver")
}
```

The `installed_at: String::new()` for bundled packages is deliberate: the wire schema requires `installedAt` non-empty, so `PluginsStore::list` (Task 6) fills it with the daemon's start time for bundled entries.

Run the tests → PASS. Also `cargo clippy -p cadred -- -D warnings` clean for the new file.

- [ ] **Step 4: Commit**

```bash
git add crates/cadred/Cargo.toml crates/Cargo.lock crates/cadred/src/plugins
git commit -m "feat(cadred): load the plugin roster from package directories

Two roots, one loader: the app's bundled packages and the state dir's
installed ones, each validated for its engines range and the files its
manifest names, with failures reported rather than dropped."
```

---

### Task 6: `PluginsStore` and `PluginsShared` read the roster

**Files:**
- Modify: `crates/cadred/src/plugins/mod.rs`
- Test: same file's `mod tests` (rewritten to use fixture roots)

- [ ] **Step 1: Rewrite the tests' fixture**

At the top of `mod tests`, replace `temp_dir` with a helper that builds a bundled root holding **copies of the real six manifests** plus the files they name, so every existing test keeps its assertions about `asset-studio`, `desktop-pet`, `zero-theme`, `ui-studio`, `3d-previewer` and `godot-play`:

```rust
/// A state dir and a bundled root holding the six real manifests with stand-in frame/service
/// files, so the roster tests exercise the loader and the real manifests together.
fn fixture(name: &str) -> (PathBuf, PackageRoots) {
    let dir = std::env::temp_dir().join(format!("cadred-plugins-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let bundled = dir.join("bundled");
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins");
    for entry in std::fs::read_dir(&source).unwrap().flatten() {
        let manifest_path = entry.path().join("manifest.json");
        if !manifest_path.is_file() { continue; }
        let manifest = packages::read_manifest(&manifest_path).unwrap();
        let out = bundled.join(&manifest.id);
        std::fs::create_dir_all(&out).unwrap();
        std::fs::copy(&manifest_path, out.join("manifest.json")).unwrap();
        if let Some(icon) = &manifest.icon { std::fs::write(out.join(icon.to_string()), "<svg/>").unwrap(); }
        for c in &manifest.contributions {
            let entry = match c {
                PluginContribution::PluginContributionEditor(e) => Some(e.entry.clone()),
                PluginContribution::PluginContributionWidget(w) => Some(w.entry.clone()),
                PluginContribution::PluginContributionService(s) => s.entry.clone(),
                PluginContribution::PluginContributionTheme(_) => None,
            };
            if let Some(entry) = entry {
                let path = out.join(&entry);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, "").unwrap();
            }
        }
    }
    let state = dir.join("state");
    std::fs::create_dir_all(&state).unwrap();
    (state.clone(), PackageRoots { bundled: Some(bundled), state_dir: state })
}
```

Every `PluginsStore::new(temp_dir("x"))` in the tests becomes `let (state, roots) = fixture("x"); let store = PluginsStore::with_roots(roots);` (and `state` where the test reads files). `relay_host(&dir, …)` takes `PackageRoots` and builds `PluginsShared::with_roots(roots, manager)`. Delete `the_zero_theme_…` assertion `assert_eq!(manifests.len(), 6, …)` in favour of `assert_eq!(store.list().len(), 6)`.

Add two new tests:

```rust
#[test]
fn the_roster_reports_installed_provenance_and_broken_directories() {
    let (state, roots) = fixture("provenance");
    let bad = roots.bundled.clone().unwrap().join("broken-one");
    std::fs::create_dir_all(&bad).unwrap();
    std::fs::write(bad.join("manifest.json"), "nope").unwrap();
    let store = PluginsStore::with_roots(roots);
    let listed = store.list();
    let studio = listed.plugins.iter().find(|p| p.manifest.id == "asset-studio").unwrap();
    let installed = studio.installed.as_ref().expect("provenance");
    assert_eq!((installed.source.as_str(), installed.version.as_str()), ("bundled", studio.manifest.version.as_str()));
    assert!(!installed.installed_at.is_empty());
    assert_eq!(listed.broken.len(), 1);
    assert!(listed.broken[0].directory.ends_with("broken-one"));
    let _ = state;
}

#[test]
fn set_enabled_refuses_an_id_the_roster_does_not_hold_and_accepts_one_it_does() {
    let (_, roots) = fixture("known-ids");
    let store = PluginsStore::with_roots(roots);
    assert!(is_unknown_plugin(&store.set_enabled("no-such-plugin", true).unwrap_err()));
    store.set_enabled("desktop-pet", true).unwrap();
}
```

`store.list()` now returns a `RosterView { plugins: Vec<MachinePluginState>, broken: Vec<MachinePluginBroken> }`; update the existing tests' `store.list().iter()` to `store.list().plugins.iter()`.

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred plugins::tests` → compile errors (`with_roots`, `RosterView`).

- [ ] **Step 2: Implement**

In `mod.rs`:

- Delete `bundled_manifests()`, the five `*_MANIFEST` constants and their `fn *_manifest()`, `known_plugin_ids()`, and the free functions `plugin_name` and `is_bundled_service`.
- `PluginsStore` becomes:

```rust
#[derive(Debug)]
pub struct PluginsStore {
    roots: PackageRoots,
    daemon_version: semver::Version,
    /// Stamped on bundled entries' `installedAt`: they were "installed" when this daemon started.
    started_at: String,
}

impl PluginsStore {
    #[must_use]
    pub fn new(state_dir: impl Into<PathBuf>) -> Self {
        Self::with_roots(PackageRoots::discover(state_dir))
    }

    #[must_use]
    pub fn with_roots(roots: PackageRoots) -> Self {
        if let Err(error) = crate::paths::migrate_pixel_studio(&roots.state_dir) {
            eprintln!("[cadre] Pixel Studio enablement migration failed; original settings retained: {error}");
        }
        Self { roots, daemon_version: packages::daemon_version(), started_at: chrono::Utc::now().to_rfc3339() }
    }

    pub fn state_dir(&self) -> &Path { &self.roots.state_dir }
    pub fn roots(&self) -> &PackageRoots { &self.roots }

    /// Read both roots now. Per call, not cached: an install (plan 2) must land on the next read.
    #[must_use]
    pub fn roster(&self) -> packages::Roster {
        packages::load_roster(&self.roots, &self.daemon_version)
    }

    #[must_use]
    pub fn package(&self, plugin_id: &str) -> Option<packages::LoadedPackage> {
        self.roster().packages.remove(plugin_id)
    }

    #[must_use]
    pub fn list(&self) -> RosterView {
        let enabled = crate::paths::read_enabled_plugins(&self.roots.state_dir);
        let roster = self.roster();
        let plugins = roster.packages.into_values().map(|package| {
            let mut installed = package.installed;
            if installed.installed_at.is_empty() { installed.installed_at = self.started_at.clone(); }
            MachinePluginState {
                enabled: enabled.contains(&package.manifest.id),
                installed: Some(cadre_protocol::generated::PluginInstalled {
                    version: installed.version, source: installed.source, url: installed.url,
                    sha256: installed.sha256, installed_at: installed.installed_at, platform: installed.platform,
                }),
                shadowed: package.shadowed.map(|version| cadre_protocol::generated::PluginShadowed { version }),
                manifest: package.manifest,
            }
        }).collect();
        RosterView { plugins, broken: roster.broken }
    }
    // set_enabled: `if self.package(plugin_id).is_none() { return Err(UnknownPlugin) }`
    // settings_of: `self.package(plugin_id).map(|p| p.manifest.settings.unwrap_or_default()).ok_or(UnknownPlugin)`
    // read_config / write_config unchanged.
}

#[derive(Clone, Debug, Default)]
pub struct RosterView {
    pub plugins: Vec<MachinePluginState>,
    pub broken: Vec<MachinePluginBroken>,
}
```

(`PluginInstalled.source` is a generated enum in Rust — check `generated.rs` for its name, likely `PluginInstallSource`, and map the record's string through `serde_json::from_value` or a small `match`; the record keeps a `String` so `installed.json` stays forward-compatible with sources this build does not know.)

- `result()` fills `broken: Some(view.broken)`, `installing: Some(Vec::new())`, `plugins: view.plugins`.
- `PluginsShared` gains `roots: PackageRoots` and `with_roots(roots, manager)`; `new(state_dir, manager)` calls `PackageRoots::discover`. `answer_roster` builds `PluginsStore::with_roots(self.roots.clone())`. Add methods:

```rust
/// A plugin's display name for a sentence a person reads; the id when the roster has no such plugin.
#[must_use]
pub fn plugin_name(&self, plugin_id: &str) -> String {
    self.store().package(plugin_id).map_or_else(|| plugin_id.to_string(), |p| p.manifest.name)
}

/// Whether the roster holds `plugin_id` and it declares a service contribution.
#[must_use]
pub fn is_service_plugin(&self, plugin_id: &str) -> bool {
    self.store().package(plugin_id).is_some_and(|p| p.manifest.contributions.iter()
        .any(|c| matches!(c, PluginContribution::PluginContributionService(_))))
}

/// Where `plugin_id`'s service child runs, read from the roster at every ask so a reinstalled
/// package's new directory is what the next spawn runs.
#[must_use]
pub fn service_entry(&self, plugin_id: &str) -> Option<packages::ServiceEntry> {
    self.store().package(plugin_id).and_then(|p| p.service_entry())
}

fn store(&self) -> PluginsStore { PluginsStore::with_roots(self.roots.clone()) }
```

- `RelayPluginsHost::handle` and `host.rs` use `self.shared.plugin_name(..)` / `self.shared.is_service_plugin(..)` where they called the free functions. In `host.rs`, `plugin_name` is called via `crate::plugins::plugin_name` — the host holds `self.plugins: Option<Arc<PluginsShared>>`; when `None` fall back to the id.

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred plugins` → PASS. `cargo test -p cadred` whole crate → any test elsewhere that referenced `bundled_manifests` (grep) is updated to read through a `PluginsStore::with_roots(fixture)` the same way.

- [ ] **Step 3: Commit**

```bash
git add crates/cadred
git commit -m "feat(cadred): answer the plugin roster from packages, not include_str

The store lists what the two package roots hold, stamped with provenance
and the directories that failed to load; the relay and local hosts ask
the shared half for a plugin's name and service-ness instead of a
compiled table."
```

### Task 7: The service child runs from its package directory

**Files:**
- Modify: `crates/cadred/src/asset_studio/supervisor.rs`, `crates/cadred/src/asset_studio/router.rs` (`Router::new`), `crates/cadred/src/daemon.rs` (composition)
- Test: `supervisor.rs` `mod tests`

- [ ] **Step 1: Write the failing test**

Replace `the_service_script_is_found_from_the_binary_or_the_checkout` and `packaged_service_resolves_without_environment_from_any_working_directory` with:

```rust
#[test]
fn a_launcher_asks_its_locator_at_every_spawn_and_runs_in_the_service_directory() {
    let root = std::env::temp_dir().join(format!("cadre-launcher-{}", uuid::Uuid::new_v4()));
    let service = root.join("pkg").join("service");
    std::fs::create_dir_all(&service).unwrap();
    std::fs::write(service.join("service.mjs"), "process.stdout.write(process.cwd())").unwrap();
    let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let locator: ServiceLocator = {
        let asked = Arc::clone(&asked);
        let service = service.clone();
        Arc::new(move || {
            asked.fetch_add(1, Ordering::SeqCst);
            Some(crate::plugins::packages::ServiceEntry { script: service.join("service.mjs"), cwd: service.clone() })
        })
    };
    let node = test_node();
    let launcher = NodeLauncher::with_locator(Arc::new(move || Ok(node.clone())), locator);
    let child = launcher.spawn().expect("spawned");
    let out = tokio::runtime::Runtime::new().unwrap().block_on(child.wait_with_output()).unwrap();
    assert_eq!(std::fs::canonicalize(String::from_utf8(out.stdout).unwrap().trim()).unwrap(), std::fs::canonicalize(&service).unwrap());
    assert_eq!(asked.load(Ordering::SeqCst), 1);
    let none: ServiceLocator = Arc::new(|| None);
    let missing = NodeLauncher::with_locator(Arc::new(|| Ok(PathBuf::from("node"))), none).spawn().unwrap_err();
    assert_eq!(missing.kind(), std::io::ErrorKind::NotFound);
    assert!(missing.to_string().contains("no package"), "{missing}");
    std::fs::remove_dir_all(root).unwrap();
}
```

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred supervisor::tests::a_launcher` → compile error.

- [ ] **Step 2: Implement the locator**

In `supervisor.rs`:

```rust
/// Where the service runs, asked at every spawn: the roster's answer for one plugin id, `None`
/// when the roster no longer holds a package with a service entry.
pub type ServiceLocator = Arc<dyn Fn() -> Option<crate::plugins::packages::ServiceEntry> + Send + Sync>;

#[derive(Clone)]
pub struct NodeLauncher {
    node: NodeResolver,
    locate: ServiceLocator,
}

impl NodeLauncher {
    /// The production launcher: Node from the runtime store, the service from the roster.
    #[must_use]
    pub fn new(node_runtime: Arc<crate::node_runtime::NodeRuntimeStore>, locate: ServiceLocator) -> Self {
        Self::with_locator(
            Arc::new(move || node_runtime.resolve().node.map(|l| l.path).ok_or_else(|| crate::node_runtime::NOT_FOUND_MESSAGE.to_string())),
            locate,
        )
    }

    #[must_use]
    pub fn with_locator(node: NodeResolver, locate: ServiceLocator) -> Self {
        Self { node, locate }
    }
}

impl Launcher for NodeLauncher {
    fn spawn(&self) -> std::io::Result<Child> {
        // Re-located per spawn: an install that replaced the package (plan 2) is what the next call runs.
        let entry = (self.locate)().ok_or_else(|| std::io::Error::new(
            std::io::ErrorKind::NotFound, "no package on this machine provides this plugin's service",
        ))?;
        if !entry.script.is_file() {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, format!("the plugin service is missing: {}", entry.script.display())));
        }
        let node = (self.node)().map_err(|reason| std::io::Error::new(std::io::ErrorKind::NotFound, reason))?;
        let mut command = tokio::process::Command::new(&node);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        command
            .arg(&entry.script)
            .current_dir(&entry.cwd)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit())
            .env_clear().envs(filtered_service_env(std::env::vars()))
            .kill_on_drop(true)
            .spawn()
    }
}
```

Delete `with_resolver`, `configured_service`, `resolve_service` and the `plugin_id` field. Update the header comment (the walk-up now lives in `plugins::packages::discover_bundled_root`).

`asset_studio/router.rs` `Router::new(authorizer, state_dir, node_runtime)` becomes `Router::new(authorizer, state_dir, node_runtime, locate: ServiceLocator)` and builds `NodeLauncher::new(node_runtime, locate)`. In `daemon.rs`, build `plugins_shared` **before** the routers (it no longer needs them at construction — `with_service` is called after), and pass `{ let shared = Arc::clone(&plugins_shared); Arc::new(move || shared.service_entry(ASSET_STUDIO_PLUGIN_ID)) }` as the locator. `ui_studio::Router::new` gets the same treatment for one commit; Task 8 deletes it.

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred` → PASS (the echo-launcher tests never touched the locator).

- [ ] **Step 3: Commit**

```bash
git add crates/cadred
git commit -m "refactor(cadred): locate a plugin's service through the roster

The launcher asks a locator at every spawn and runs the child in the
package's service directory, so a reinstalled package is what the next
call runs; the binary/checkout walk-up for one service.mjs is gone."
```

---

### Task 8: The generic Node service router, and UI Studio on it

**Files:**
- Create: `crates/cadred/src/plugins/node_service.rs`
- Delete: `crates/cadred/src/ui_studio.rs`
- Modify: `crates/cadred/src/plugins/mod.rs` (`ServicePlugin` impls, `attach_node_services`), `crates/cadred/src/daemon.rs`, `crates/cadred/src/host.rs` (`ui_studio` field, `with_ui_studio`, `service_for`, `settle_asset_studio`), `crates/cadred/src/lib.rs` (`pub mod ui_studio` removed)
- Test: `node_service.rs` `mod tests` (ported from `ui_studio.rs`'s), `plugins/mod.rs` tests that named `ui_studio`

- [ ] **Step 1: Write the failing tests**

`node_service.rs`'s tests are `ui_studio.rs`'s five tests with the router built from a manifest instead of constants. Port them verbatim with these changes: `router(dir, role)` becomes

```rust
fn spec() -> ServiceSpec {
    ServiceSpec {
        plugin_id: "ui-studio".into(),
        contribution_ids: vec!["ui-studio.service".into(), "ui-studio.editor".into()],
        methods: [("scene.list", false, false), ("layout.list", false, false), ("design.save", true, false), ("status", false, false), ("secretive", false, true)]
            .into_iter().map(|(name, write, secrets)| MethodSpec { name: name.into(), write, secrets }).collect(),
    }
}
fn router(dir: &std::path::Path, role: Option<Role>) -> Router {
    /* same authorizer construction as before */
    Router::with_supervisor(spec(), authorizer, dir, echo_supervisor())
}
```

and add one new test:

```rust
#[tokio::test]
async fn a_method_declared_with_secrets_is_handed_the_plugins_secrets_and_others_are_not() {
    let dir = temp_dir("secrets");
    crate::paths::write_plugin_secrets(&dir, "ui-studio", &[("apiKey".to_string(), Some("sk-1".to_string()))].into_iter().collect()).unwrap();
    let router = router(&dir, Some(Role::Owner));
    let wire = Arc::new(Wire::default());
    router.handle(call("secretive", serde_json::json!({})), wire.clone()).await;
    assert_eq!(result_of(&wire)["value"]["secret"], r#"{"apiKey":"sk-1"}"#);
    let plain = Arc::new(Wire::default());
    router.handle(call("status", serde_json::json!({})), plain.clone()).await;
    assert_eq!(result_of(&plain)["value"]["secret"], serde_json::Value::Null);
}
```

and replace `the_access_split_is_eleven_writes_and_the_rest_reads` + `the_manifest_and_the_router_agree…` with:

```rust
#[test]
fn a_spec_is_read_from_a_manifests_service_contribution() {
    let manifest: PluginManifest = serde_json::from_str(include_str!("../../../../plugins/ui-studio/manifest.json")).unwrap();
    let spec = ServiceSpec::from_manifest(&manifest).expect("ui-studio declares a node service");
    assert_eq!(spec.plugin_id, "ui-studio");
    assert_eq!(spec.methods.len(), 27);
    assert_eq!(spec.methods.iter().filter(|m| m.write).count(), 11);
    assert_eq!(spec.access_of("design.export"), FsAccess::Write);
    assert_eq!(spec.access_of("scene.preview"), FsAccess::Read);
    let native: PluginManifest = serde_json::from_str(include_str!("../../../../plugins/godot-play/manifest.json")).unwrap();
    assert!(ServiceSpec::from_manifest(&native).is_none(), "a native service has no generic spec");
}
```

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred node_service` → compile errors.

- [ ] **Step 2: Implement `node_service.rs`**

Copy `ui_studio.rs` to `plugins/node_service.rs` and make these changes (everything else — `Caller`, `Inner`, sweeper, `handle`/`handle_authorized`, `reply` — stays):

```rust
//! The generic host for a package's `node` service: `ui_studio.rs` with its constants read from
//! the manifest. Spec 2026-09-08 §2.4. What a plugin declares -- its method whitelist, which
//! methods write, which are handed its secrets -- is the whole of what differs between two Node
//! services, so it is data, and the router is one.

/// What the manifest says about one node service.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceSpec {
    pub plugin_id: String,
    /// Every contribution id a call may address (the service's own and the plugin's UI ones).
    pub contribution_ids: Vec<String>,
    pub methods: Vec<MethodSpec>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MethodSpec { pub name: String, pub write: bool, pub secrets: bool }

impl ServiceSpec {
    /// `Some` for a manifest with a `node` service; `None` for a native one or no service at all.
    #[must_use]
    pub fn from_manifest(manifest: &PluginManifest) -> Option<Self> {
        let service = manifest.contributions.iter().find_map(|c| match c {
            PluginContribution::PluginContributionService(s) if s.runtime == PluginServiceRuntime::Node => Some(s),
            _ => None,
        })?;
        let contribution_ids = manifest.contributions.iter().map(|c| serde_json::to_value(c).ok()?.get("id")?.as_str().map(str::to_string)).flatten().collect();
        let methods = service.methods.iter().flatten().map(|m| MethodSpec {
            name: m.name.clone(), write: m.access == PluginServiceAccess::Write, secrets: m.secrets.unwrap_or(false),
        }).collect();
        Some(Self { plugin_id: manifest.id.clone(), contribution_ids, methods })
    }

    #[must_use]
    pub fn access_of(&self, method: &str) -> FsAccess {
        if self.methods.iter().any(|m| m.name == method && m.write) { FsAccess::Write } else { FsAccess::Read }
    }

    fn method(&self, name: &str) -> Option<&MethodSpec> { self.methods.iter().find(|m| m.name == name) }
}
```

`Router::new(spec, authorizer, state_dir, node_runtime, locate)` and `with_supervisor(spec, authorizer, state_dir, supervisor)`; `Inner` gains `spec: ServiceSpec`. `resolve` checks `call.plugin_id == spec.plugin_id` and `spec.contribution_ids.contains(&call.contribution_id)`, with the messages `"That call is not addressed to {name}."` / `"{name} has no such contribution."` where `name` is the plugin id. `dispatch`:

```rust
let Some(method) = self.inner.spec.method(call.method.as_str()) else {
    return Err(StudioError::new("UNKNOWN_METHOD", format!("{} has no '{}' endpoint.", self.inner.spec.plugin_id, call.method)));
};
let params = call.params.clone().unwrap_or(serde_json::Value::Null);
let config = serde_json::Value::Object(crate::paths::read_plugin_config(&self.inner.state_dir, &self.inner.spec.plugin_id));
let body = serde_json::json!({ "config": config, "params": params });
let secret = method.secrets.then(|| {
    serde_json::to_string(&crate::paths::read_plugin_secrets(&self.inner.state_dir, &self.inner.spec.plugin_id)).unwrap_or_default()
});
let answered = self.inner.supervisor.call(caller.generation, &method.name, &caller.workspace.root, caller.workspace.can_write(), body, secret, Vec::new()).await?;
Ok(answered.value)
```

(`PluginServiceRuntime` / `PluginServiceAccess` are the generated enum names — confirm in `generated.rs`.)

In `plugins/mod.rs`: replace `impl ServicePlugin for crate::ui_studio::Router` with the same impl for `node_service::Router` (the `refuse` arm uses `crate::asset_studio::router::reply_unroutable`). Add to `PluginsShared`:

```rust
/// Build a generic router for every `node` service the roster holds and attach it. Called once
/// at start; plan 2 calls it again after an install, which is why it is a method and not a
/// constructor step.
pub fn attach_node_services(
    self: &Arc<Self>,
    authorizer: impl Fn() -> crate::asset_studio::StudioAuthorizer,
    node_runtime: Arc<crate::node_runtime::NodeRuntimeStore>,
) {
    for (id, package) in self.store().roster().packages {
        let Some(spec) = node_service::ServiceSpec::from_manifest(&package.manifest) else { continue };
        let locate: crate::asset_studio::supervisor::ServiceLocator = { let shared = Arc::clone(self); let id = id.clone(); Arc::new(move || shared.service_entry(&id)) };
        let router = node_service::Router::new(spec, authorizer(), self.roots.state_dir.clone(), Arc::clone(&node_runtime), locate);
        self.set_service(id, Arc::new(router));
    }
}
```

`daemon.rs`: delete the `ui_studio` router construction and its `with_service`; after `plugins_shared` is built and asset-studio/godot-play are attached, call `plugins_shared.attach_node_services(|| StudioAuthorizer::new(...same as the others...), Arc::clone(&node_runtime));` and delete `.with_ui_studio(ui_studio.clone())`.

`host.rs`: delete the `ui_studio` field, `with_ui_studio`, its arm in `service_for`, its `set_service` calls and its line in `settle_asset_studio`. `lib.rs`: remove `pub mod ui_studio;`. `git rm crates/cadred/src/ui_studio.rs`. Fix the three tests in `plugins/mod.rs` that named `crate::ui_studio::*` (`routers()` returns a `node_service::Router` built with `ServiceSpec::from_manifest` of the fixture's ui-studio manifest; the constants become string literals `"ui-studio"`, `"ui-studio.editor"`).

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred` → PASS. `grep -rn ui_studio crates/` → only comments, if any; fix them.

- [ ] **Step 3: Commit**

```bash
git add -A crates/cadred
git commit -m "feat(cadred): route any node service through one manifest-driven router

ui_studio.rs is deleted; its method whitelist and write list now live in
the ui-studio manifest and a generic router reads them, attaches to the
shared plugin state for every node service the roster holds, and hands a
method the plugin's secrets only when the manifest says so."
```

---

### Task 9: `machine.plugins.asset.read` streams a package file

**Files:**
- Modify: `crates/cadred/src/plugins/mod.rs` (`PluginsShared::answer_asset_read`, `RelayPluginsHost` arm, `addressed_machine`), `crates/cadred/src/host.rs` (local arm)
- Test: `plugins/mod.rs` tests

- [ ] **Step 1: Write the failing tests**

```rust
/// A reply context that records binary frames.
#[derive(Default)]
struct BinaryWire { events: std::sync::Mutex<Vec<DaemonEvent>>, frames: std::sync::Mutex<Vec<(cadre_protocol::generated::BinaryFrameHeader, Vec<u8>)>> }
impl cadre_fs::ReplyContext for BinaryWire {
    fn connection_id(&self) -> &str { "c1" }
    fn reply(&self, event: DaemonEvent) { self.events.lock().unwrap().push(event); }
    fn supports_binary(&self) -> bool { true }
    fn reply_binary(&self, header: cadre_protocol::generated::BinaryFrameHeader, payload: &[u8]) { self.frames.lock().unwrap().push((header, payload.to_vec())); }
}

fn asset_read(plugin_id: &str, path: &str) -> cadre_protocol::generated::MachinePluginsAssetReadCmd {
    cadre_protocol::generated::MachinePluginsAssetReadCmd {
        r#type: "machine.plugins.asset.read".into(), machine_id: "m-1".into(), plugin_id: plugin_id.into(), path: path.into(), request_id: "a-1".into(),
    }
}

#[tokio::test]
async fn an_asset_read_streams_a_named_file_in_chunks_and_refuses_an_unnamed_path() {
    let (_, roots) = fixture("asset-read");
    let frame = roots.bundled.clone().unwrap().join("desktop-pet").join("frame").join("desktop-pet.widget.html");
    std::fs::write(&frame, vec![b'x'; 300 * 1024]).unwrap();
    let registry = Arc::new(crate::adapters::create_adapter_registry());
    let shared = Arc::new(PluginsShared::with_roots(roots, cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry))));
    let wire = Arc::new(BinaryWire::default());
    shared.answer_asset_read(&asset_read("desktop-pet", "frame/desktop-pet.widget.html"), wire.clone(), &now).await;
    let frames = wire.frames.lock().unwrap().clone();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0].0.r#type, "plugin.asset.chunk");
    assert_eq!((frames[0].0.seq, frames[0].0.r#final), (Some(0), Some(false)));
    assert_eq!((frames[1].0.seq, frames[1].0.r#final), (Some(1), Some(true)));
    assert_eq!(frames[0].1.len() + frames[1].1.len(), 300 * 1024);
    assert_eq!(frames[0].0.request_id, "a-1");
    assert!(wire.events.lock().unwrap().is_empty());

    for (plugin, path) in [("desktop-pet", "frame/other.html"), ("desktop-pet", "icon.png"), ("no-such", "icon.svg")] {
        let wire = Arc::new(BinaryWire::default());
        shared.answer_asset_read(&asset_read(plugin, path), wire.clone(), &now).await;
        assert!(wire.frames.lock().unwrap().is_empty(), "{plugin}/{path}");
        let events = wire.events.lock().unwrap().clone();
        assert_eq!(events.len(), 1, "{plugin}/{path}: one refusal");
        assert!(message_of(&events[0]).contains(path) || message_of(&events[0]).contains(plugin), "{}", message_of(&events[0]));
    }
    let disabled = Arc::new(BinaryWire::default());
    shared.answer_asset_read(&asset_read("desktop-pet", "icon.svg"), disabled.clone(), &now).await;
    assert_eq!(disabled.frames.lock().unwrap().len(), 1, "a disabled plugin's icon still reads: the Store shows it");
}

#[tokio::test]
async fn over_a_relay_any_role_reads_an_asset_and_a_stranger_falls_through() {
    use cadre_forwarder::ForwarderHost as _;
    let (_, roots) = fixture("relay-asset");
    let (host, inner, _) = relay_host(roots, Vec::new());
    let wire = Arc::new(RelayWire::default());
    host.handle(ClientCommand::MachinePluginsAssetReadCmd(asset_read("desktop-pet", "icon.svg")), &wire.caller("mate")).await;
    let frames = wire.binary_settled().await;   // add a frames Vec + this helper to RelayWire, filled by the binary reply closure
    assert_eq!(frames.len(), 1);
    assert!(inner.seen.lock().unwrap().is_empty());
    let wire = Arc::new(RelayWire::default());
    host.handle(ClientCommand::MachinePluginsAssetReadCmd(asset_read("desktop-pet", "icon.svg")), &wire.caller("nobody")).await;
    assert_eq!(inner.seen.lock().unwrap().as_slice(), ["machine.plugins.asset.read"]);
}
```

(`RelayWire::caller` currently passes `Arc::new(|_, _| {})` as the binary reply; change it to push into `self.frames`.)

- [ ] **Step 2: Implement**

In `PluginsShared`:

```rust
/// Chunk size, the filesystem's: one shape for every reassembler.
const ASSET_CHUNK_BYTES: usize = 256 * 1024;

/// Stream one package file the manifest names. Any role: a frame document and an icon are what
/// the Store and the pane show, and the daemon enforces every write elsewhere. Spawn-blocking for
/// the read; the frames go out on the caller's context.
pub async fn answer_asset_read(&self, cmd: &MachinePluginsAssetReadCmd, ctx: Arc<dyn cadre_fs::ReplyContext>, now: &(dyn Fn() -> String + Send + Sync)) {
    let refuse = |message: String| ctx.reply(error(&message, Some(cmd.request_id.clone()), now));
    let Some(package) = self.store().package(&cmd.plugin_id) else {
        return refuse(format!("\"{}\" is not a plugin this machine has", cmd.plugin_id));
    };
    if !package.readable_paths().iter().any(|p| p == &cmd.path) {
        return refuse(format!("{} does not provide {}", package.manifest.name, cmd.path));
    }
    if !ctx.supports_binary() {
        return refuse("this connection cannot carry a plugin asset".to_string());
    }
    let file = package.dir.join(&cmd.path);
    let bytes = match tokio::task::spawn_blocking(move || std::fs::read(&file)).await {
        Ok(Ok(bytes)) if bytes.len() <= PLUGIN_ASSET_MAX_BYTES => bytes,
        Ok(Ok(_)) => return refuse(format!("{} is larger than a plugin asset may be", cmd.path)),
        Ok(Err(err)) => return refuse(format!("{} could not be read: {err}", cmd.path)),
        Err(_) => return refuse(format!("{} could not be read", cmd.path)),
    };
    let total = bytes.len();
    let mut seq = 0;
    let mut offset = 0;
    loop {
        let end = (offset + ASSET_CHUNK_BYTES).min(total);
        ctx.reply_binary(cadre_protocol::generated::BinaryFrameHeader {
            r#type: "plugin.asset.chunk".to_string(), request_id: cmd.request_id.clone(), machine_id: Some(cmd.machine_id.clone()),
            seq: Some(seq), r#final: Some(end >= total), content_type: Some(content_type(&cmd.path).to_string()),
            cols: None, error: None, rows: None, session_id: None, truncated: None,
        }, &bytes[offset..end]);
        seq += 1;
        offset = end;
        if offset >= total { break; }
    }
}
```

with `PLUGIN_ASSET_MAX_BYTES: usize = 64 * 1024 * 1024` and `content_type` mapping `.html` → `text/html`, `.svg` → `image/svg+xml`, `.png` → `image/png`. An empty file sends one `seq: 0 / final: true` frame with no payload.

`RelayPluginsHost`: add `MachinePluginsAssetReadCmd` to `addressed_machine`; in `handle`, inside `if role.is_some()`, before `answer_roster`:

```rust
if let ClientCommand::MachinePluginsAssetReadCmd(cmd) = &command {
    let shared = Arc::clone(&self.shared);
    let ctx = crate::fs::RelayFsContext::of(caller);
    let cmd = cmd.clone();
    let now = Arc::clone(&self.now);
    tokio::spawn(async move { shared.answer_asset_read(&cmd, ctx, &*now).await });
    return;
}
```

`host.rs`: add an arm beside the `MachinePlugins*` block:

```rust
ClientCommand::MachinePluginsAssetReadCmd(cmd) => {
    if let Some(shared) = &self.plugins {
        let shared = Arc::clone(shared);
        let ctx = FsContext::of(ctx);
        let cmd = cmd.clone();
        let now = Arc::clone(&self.now);
        tokio::spawn(async move { shared.answer_asset_read(&cmd, ctx, &*now).await });
        return;
    }
}
```

`packages/transport/src/multi-machine.ts`: add `case "machine.plugins.asset.read":` to the machine-addressed block (with a one-line comment: a frame document is one machine's file). Add the case to `multi-machine.test.ts`'s routing table test.

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred plugins` → PASS; `pnpm --filter @cadre/transport test` → PASS.

- [ ] **Step 3: Commit**

```bash
git add crates/cadred packages/transport
git commit -m "feat(cadred): stream a package's frame document or icon on request

machine.plugins.asset.read answers with plugin.asset.chunk binary frames
for exactly the files a manifest names, on the local socket and, for any
role, over a relay binding; the client reads frames from the daemon
instead of its own bundle."
```

### Task 10: One JS-side IPC helper for every Node service

**Files:**
- Create: `plugins/frame-runtime/service-ipc.mjs`, `plugins/frame-runtime/service-ipc.test.mjs`
- Modify: `plugins/asset-studio/service.mjs` (lines 38–39, 84–90, 445–460), `plugins/ui-studio/service.mjs` (130–170)
- Modify: `plugins/frame-runtime/package.json` (`exports` gains `"./service-ipc": "./service-ipc.mjs"`; add `"test": "node --test service-ipc.test.mjs"`)

- [ ] **Step 1: Write the failing test**

`plugins/frame-runtime/service-ipc.test.mjs`:

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { encodeFrame, serve, MAX_JSON, MAX_BLOB } from "./service-ipc.mjs";

function frames(buffer) {
  const out = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const j = buffer.readUInt32BE(offset), b = buffer.readUInt32BE(offset + 4);
    out.push({ head: JSON.parse(buffer.subarray(offset + 8, offset + 8 + j).toString()), blob: buffer.subarray(offset + 8 + j, offset + 8 + j + b) });
    offset += 8 + j + b;
  }
  return out;
}

test("serve answers each request by op, carries a blob both ways, and reports a thrown error", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const chunks = [];
  stdout.on("data", (c) => chunks.push(c));
  serve({
    echo: async (request, blob) => [{ op: request.op, bytes: blob.length, write: request.can_write }, Buffer.from("out")],
    boom: async () => { const e = new Error("no"); e.code = "BOOM"; e.recoverable = true; throw e; },
  }, { stdin, stdout, exit: () => {} });
  stdin.write(encodeFrame({ id: 1, op: "echo", workspace: "/w", can_write: true, body: {} }, Buffer.from("in")));
  stdin.write(encodeFrame({ id: 2, op: "boom", workspace: "/w", can_write: false, body: {} }));
  stdin.write(encodeFrame({ id: 3, op: "missing", workspace: "/w", can_write: false, body: {} }));
  await new Promise((r) => setTimeout(r, 50));
  const answered = frames(Buffer.concat(chunks)).sort((a, b) => a.head.id - b.head.id);
  assert.deepEqual(answered[0].head, { id: 1, ok: { value: { op: "echo", bytes: 2, write: true } } });
  assert.equal(answered[0].blob.toString(), "out");
  assert.deepEqual(answered[1].head, { id: 2, err: { code: "BOOM", message: "no", recoverable: true } });
  assert.equal(answered[2].head.err.code, "UNKNOWN_METHOD");
});

test("an oversize frame exits with status 2 and the bounds match cadre-plugin-ipc", () => {
  assert.equal(MAX_JSON, 8 * 1024 * 1024);
  assert.equal(MAX_BLOB, 24 * 1024 * 1024);
  const stdin = new PassThrough();
  let exited;
  serve({}, { stdin, stdout: new PassThrough(), exit: (code) => { exited = code; } });
  const header = Buffer.alloc(8); header.writeUInt32BE(MAX_JSON + 1, 0);
  stdin.write(header);
  assert.equal(exited, 2);
});
```

Run: `node --test plugins/frame-runtime/service-ipc.test.mjs` → FAIL (module missing).

- [ ] **Step 2: Implement**

```js
// The JS half of `crates/cadre-plugin-ipc`: length-prefixed frames on stdin/stdout,
//   u32 BE json_len | u32 BE blob_len | json | blob
// with the transport's two bounds. A service imports `serve` and hands it its handlers; nothing
// here knows what an op means. stdout is the protocol, so a service logs to stderr.
export const MAX_JSON = 8 * 1024 * 1024;
export const MAX_BLOB = 24 * 1024 * 1024;

export function encodeFrame(head, blob = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(head));
  if (json.length > MAX_JSON || blob.length > MAX_BLOB) throw new Error("frame exceeds IPC bounds");
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32BE(json.length, 0);
  header.writeUInt32BE(blob.length, 4);
  return Buffer.concat([header, json, blob]);
}

function serviceError(error) {
  return {
    code: typeof error?.code === "string" ? error.code : "INTERNAL_ERROR",
    message: error instanceof Error ? error.message : String(error),
    recoverable: error?.recoverable === true,
  };
}

/**
 * Serve `handlers` (`{ [op]: async (request, blob) => value | [value, blob] }`) until stdin ends.
 * An op with no handler answers `UNKNOWN_METHOD`; a thrown error answers `err` with its `code`,
 * `message` and `recoverable`. `exit` runs when stdin ends or a frame breaks the bounds.
 */
export function serve(handlers, { stdin = process.stdin, stdout = process.stdout, exit = (code) => process.exit(code) } = {}) {
  const write = (head, blob) => stdout.write(encodeFrame(head, blob));
  async function handle(request, blob) {
    const handler = handlers[request.op];
    if (handler === undefined) {
      write({ id: request.id, err: { code: "UNKNOWN_METHOD", message: `no handler for ${request.op}`, recoverable: false } });
      return;
    }
    try {
      const answer = await handler(request, blob);
      const [value, out] = Array.isArray(answer) && Buffer.isBuffer(answer[1]) ? answer : [answer, undefined];
      write({ id: request.id, ok: { value: value === undefined ? null : value } }, out);
    } catch (error) {
      write({ id: request.id, err: serviceError(error) });
    }
  }
  let input = Buffer.alloc(0);
  stdin.on("data", (chunk) => {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 8) {
      const jsonLength = input.readUInt32BE(0);
      const blobLength = input.readUInt32BE(4);
      if (jsonLength > MAX_JSON || blobLength > MAX_BLOB) { exit(2); return; }
      const frameLength = 8 + jsonLength + blobLength;
      if (input.length < frameLength) return;
      const request = JSON.parse(input.subarray(8, 8 + jsonLength).toString("utf8"));
      const blob = input.subarray(8 + jsonLength, frameLength);
      input = input.subarray(frameLength);
      void handle(request, blob);
    }
  });
  stdin.on("end", () => exit(0));
}
```

Run the test → PASS.

- [ ] **Step 3: Use it from both services**

`plugins/asset-studio/service.mjs`: add `import { serve } from "./cadre-ipc.mjs";` (the build copies the helper beside the service as `cadre-ipc.mjs`; for the checkout's source layout add `plugins/asset-studio/cadre-ipc.mjs` as a one-line re-export `export * from "../frame-runtime/service-ipc.mjs";` — the build's copy overwrites it in `dist/service/`). Delete `MAX_JSON`, `MAX_BLOB`, `input`, `writeFrame`, `handleFrame` and the `process.stdin.on("data", …)` block. `dispatch(request, blob)` already returns `[value, blob]` and throws `AssetStudioError`s (which carry `code`/`recoverable`); replace the removed block with:

```js
serve(new Proxy({}, { get: (_, op) => (request, blob) => dispatch({ ...request, op }, blob) }));
```

— or, cleaner, refactor `dispatch`'s `switch (op)` into an object of handlers and pass it. Either way `UNKNOWN_METHOD` keeps its current sentence: keep the throw in `dispatch`'s fallthrough.

`plugins/ui-studio/service.mjs`: same import (`plugins/ui-studio/cadre-ipc.mjs` re-export shim), delete lines 130–170, add `serve(Object.fromEntries(ENDPOINTS.map((op) => [op, (request) => dispatch(request)])))` where `ENDPOINTS` is whatever list the file already dispatches over (read the file; keep the stderr logging of an internal error by wrapping `dispatch`).

`build-plugin-packages.mjs`'s `SERVICES` tables: the copied `files` lists must not include `cadre-ipc.mjs` (the build writes the real helper there).

- [ ] **Step 4: Run the real services once**

Run: `node packages/client/scripts/build-plugin-packages.mjs` then
`cd crates && CADRE_LIVE_RELAY=skip cargo test -p cadred asset_studio` and `… node_service` → PASS (the echo supervisor does not run the real service; this proves nothing about the refactor). Then the daemon-backed client tests: `CADRE_TEST_BINARY= pnpm --filter @cadre/client exec vitest run src/plugins/hostInstall.test.ts src/store/controller.plugins.test.ts` → PASS. The real proof is the e2e in Task 17 (`plugin-ui-studio-real-daemon.spec.ts`).

- [ ] **Step 5: Commit**

```bash
git add plugins/frame-runtime plugins/asset-studio plugins/ui-studio packages/client/scripts/build-plugin-packages.mjs
git commit -m "refactor(adapter): share one JS frame codec between the node services

Both services re-implemented the 8-byte header and the two byte limits
as literals; serve() in the frame runtime is now the JS half of
cadre-plugin-ipc and ships inside every package's service directory."
```

---

### Task 11: The loader frame

**Files:**
- Create: `packages/client/plugin-frame-loader.html`, `packages/client/src/plugins/frameLoader.ts`, `packages/client/src/plugins/frameLoader.test.ts`
- Rename: `packages/client/src/workbench/pluginAssetOrigin.ts` → `pluginFrameLoader.ts` (+ its test)
- Modify: `packages/client/src/main.tsx`, `packages/client/src/scenarios/main.tsx`, `registry.tsx` (the `setPluginAssetOrigin` hook → `setPluginFrameLoader`)

- [ ] **Step 1: The loader's pure core and its tests**

`frameLoader.ts` separates the decision (what to do with a posted document) from the DOM so it can be unit-tested:

```ts
/**
 * The one frame document the app ships and hashes: it receives a package's frame HTML from the
 * host and runs it. Spec 2026-09-08 §3.3. Everything that decides is in `planDocument`, which
 * touches no DOM; `runLoader` is the thin DOM shell around it.
 */
export const PLUGIN_FRAME_MAX_BYTES = 32 * 1024 * 1024;
export const PLUGIN_FRAME_DOCUMENT_MESSAGE = "cadre-plugin-bridge.document";
export const PLUGIN_FRAME_LOADED_MESSAGE = "cadre-plugin-bridge.loaded";

export type DocumentPlan =
  | { kind: "run"; html: string }
  | { kind: "refuse"; reason: string };

/** Refuse anything that is not a self-contained document: no `<script src>`, at least one module. */
export function planDocument(raw: unknown): DocumentPlan {
  if (typeof raw !== "object" || raw === null) return { kind: "refuse", reason: "not a message" };
  const data = raw as { type?: unknown; html?: unknown };
  if (data.type !== PLUGIN_FRAME_DOCUMENT_MESSAGE) return { kind: "refuse", reason: "not a document message" };
  if (typeof data.html !== "string") return { kind: "refuse", reason: "no html" };
  if (data.html.length > PLUGIN_FRAME_MAX_BYTES) return { kind: "refuse", reason: "document too large" };
  if (/<script\b[^>]*\bsrc\s*=/i.test(data.html)) return { kind: "refuse", reason: "document fetches a script" };
  if (!/<script\b[^>]*type="module"[^>]*>[^<]/.test(data.html)) return { kind: "refuse", reason: "document has no module script" };
  return { kind: "run", html: data.html };
}

/** Execute one parsed document's module scripts in order through blob imports. */
export async function executeModules(doc: Document, importModule: (url: string) => Promise<unknown> = (url) => import(/* @vite-ignore */ url)): Promise<number> {
  const scripts = Array.from(doc.querySelectorAll('script[type="module"]'));
  for (const script of scripts) {
    const url = URL.createObjectURL(new Blob([script.textContent ?? ""], { type: "text/javascript" }));
    try { await importModule(url); } finally { URL.revokeObjectURL(url); }
    script.remove();
  }
  return scripts.length;
}

export function runLoader(win: Window = window): void {
  let taken = false;
  win.addEventListener("message", async (event) => {
    if (event.source !== win.parent || taken) return;
    const plan = planDocument(event.data);
    if (plan.kind === "refuse") return;
    taken = true;
    win.document.documentElement.innerHTML = plan.html;
    try {
      await executeModules(win.document);
      win.parent.postMessage({ type: PLUGIN_FRAME_LOADED_MESSAGE }, "*");
    } catch (error) {
      win.parent.postMessage({ type: PLUGIN_FRAME_LOADED_MESSAGE, error: String(error instanceof Error ? error.message : error) }, "*");
    }
  });
}
```

`frameLoader.test.ts`:

```ts
import { describe, expect, it, vi } from "vitest";
import { executeModules, planDocument, PLUGIN_FRAME_DOCUMENT_MESSAGE } from "./frameLoader.js";

describe("planDocument", () => {
  const ok = { type: PLUGIN_FRAME_DOCUMENT_MESSAGE, html: '<html><body><script type="module">1</script></body></html>' };
  it("runs a self-contained document and refuses the rest", () => {
    expect(planDocument(ok)).toEqual({ kind: "run", html: ok.html });
    expect(planDocument({ ...ok, html: '<script type="module" src="/x.js"></script>' }).kind).toBe("refuse");
    expect(planDocument({ ...ok, html: "<html></html>" }).kind).toBe("refuse");
    expect(planDocument({ ...ok, type: "other" }).kind).toBe("refuse");
    expect(planDocument({ ...ok, html: "x".repeat(32 * 1024 * 1024 + 1) }).kind).toBe("refuse");
    expect(planDocument(null).kind).toBe("refuse");
  });
});

describe("executeModules", () => {
  it("imports each module script in document order and removes it", async () => {
    const doc = new DOMParser().parseFromString('<html><body><script type="module">a</script><p></p><script type="module">b</script></body></html>', "text/html");
    const seen: string[] = [];
    globalThis.URL.createObjectURL ??= vi.fn(() => "blob:x") as never;
    globalThis.URL.revokeObjectURL ??= vi.fn() as never;
    const importer = vi.fn(async (url: string) => { seen.push(url); });
    expect(await executeModules(doc, importer)).toBe(2);
    expect(importer).toHaveBeenCalledTimes(2);
    expect(doc.querySelectorAll("script").length).toBe(0);
  });
});
```

Run: `pnpm --filter @cadre/client exec vitest run src/plugins/frameLoader.test.ts` → FAIL, then create the file → PASS.

- [ ] **Step 2: The loader document**

`packages/client/plugin-frame-loader.html`:

```html
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Plugin</title>
  </head>
  <body>
    <script type="module" src="/src/plugins/frameLoader.entry.ts"></script>
  </body>
</html>
```

`packages/client/src/plugins/frameLoader.entry.ts`: `import { runLoader } from "./frameLoader.js"; runLoader();`

Run: `node packages/client/scripts/build-plugin-packages.mjs` → `dist-plugin/plugin-frame-loader.html` exists with one inline module and no `src=`. `node -e "import('./packages/client/scripts/plugin-frame-csp.mjs').then(m => console.log(m.shippedCsp()))"` prints a policy with exactly one `'sha256-…'` and `blob:` in `script-src`.

- [ ] **Step 3: Rename the boot-time state module**

`git mv packages/client/src/workbench/pluginAssetOrigin.ts packages/client/src/workbench/pluginFrameLoader.ts` (and the `.test.ts`). Inside: it tracks **one** URL, `PLUGIN_FRAME_LOADER_URL = "/plugin-frames/plugin-frame-loader.html"` — served by the vite plugin from `dist-plugin/` in dev and emitted into `dist/plugin-frames/` in the build (add that one file to `vite.config.ts`'s `cadre-plugin-frames` plugin beside the package files). Rename: `PluginAssetOriginState` → `PluginFrameLoaderState`, `pluginAssetOriginState()` → `pluginFrameLoaderState()`, `whenPluginAssetOriginResolved()` → `whenPluginFrameLoaderResolved()`, `resolvePluginAssetOrigin()` → `resolvePluginFrameLoader()`, the two test hooks likewise. Delete the `CADRE_TARGET === "web"` block (the loader is a static file the web build ships too). Keep `isSelfContainedPluginDocument` (it now checks the loader). Update the header comment to say what the loader is and that package documents are checked by the loader itself.

Fix every importer (`grep -rn pluginAssetOrigin packages/client/src packages/client/e2e`): `main.tsx`, `scenarios/main.tsx`, `scenarios/registry.tsx` (`setPluginFrameLoader` hook name), `pluginPane.ts` (Task 13 rewrites it; for now rename the calls), `e2e/csp.spec.ts`, `e2e/packaged.spec.ts` (comments and the `setPluginAssetOrigin` call).

Run: `pnpm --filter @cadre/client exec tsc -b` → clean; `pnpm --filter @cadre/client exec vitest run src/workbench/pluginFrameLoader.test.ts` → PASS.

- [ ] **Step 4: Commit**

```bash
git add -A packages/client/plugin-frame-loader.html packages/client/src packages/client/e2e packages/client/vite.config.ts
git commit -m "feat(desktop): add the loader frame that runs a package's document

One hashed frame document receives a package's self-contained HTML over
postMessage, refuses anything that fetches a script, and executes its
module scripts in order through blob: imports."
```

---

### Task 12: `readPluginAsset` — frames and icons from the daemon

**Files:**
- Create: `packages/client/src/workbench/pluginAssets.ts`, `pluginAssets.test.ts`, `packages/client/src/plugins/pluginAssetClient.ts`, `pluginAssetClient.test.ts`
- Modify: `packages/client/src/plugins/hostInstall.ts` (install the engine source), `packages/client/src/scenarios/main.tsx` (install the fetch source)

- [ ] **Step 1: Failing tests for the seam and cache**

`pluginAssets.test.ts`:

```ts
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPluginAsset, resetPluginAssetsForTest, setPluginAssetSource, PLUGIN_ASSET_SOURCE_MISSING } from "./pluginAssets.js";

afterEach(resetPluginAssetsForTest);

describe("readPluginAsset", () => {
  it("reads through the installed source once per (machine, plugin, version, path) and caches", async () => {
    const read = vi.fn(async () => new TextEncoder().encode("<html/>"));
    setPluginAssetSource({ read });
    const a = await readPluginAsset("m", "p", "1.0.0", "frame/p.editor.html");
    const b = await readPluginAsset("m", "p", "1.0.0", "frame/p.editor.html");
    await readPluginAsset("m", "p", "1.0.1", "frame/p.editor.html");
    expect(new TextDecoder().decode(a)).toBe("<html/>");
    expect(b).toBe(a);
    expect(read).toHaveBeenCalledTimes(2);
  });
  it("does not cache a failure, and refuses with no source", async () => {
    await expect(readPluginAsset("m", "p", "1.0.0", "icon.svg")).rejects.toThrow(PLUGIN_ASSET_SOURCE_MISSING);
    const read = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(new Uint8Array([1]));
    setPluginAssetSource({ read });
    await expect(readPluginAsset("m", "p", "1.0.0", "icon.svg")).rejects.toThrow("down");
    expect(await readPluginAsset("m", "p", "1.0.0", "icon.svg")).toEqual(new Uint8Array([1]));
  });
});
```

`pluginAssetClient.test.ts` (model it on `assetStudioTransfers.test.ts`'s fake engine):

```ts
import { describe, expect, it } from "vitest";
import { createEnginePluginAssetSource } from "./pluginAssetClient.js";
import { fakeEngine } from "./assetStudioTransfers.test-support.js"; // if no such helper exists, inline a minimal Engine double: send() records the command, onEvent/onBinary hand back emitters

describe("createEnginePluginAssetSource", () => {
  it("sends machine.plugins.asset.read and reassembles the chunks in seq order", async () => {
    const engine = fakeEngine();
    const source = createEnginePluginAssetSource(engine, { timeoutMs: 1000 });
    const pending = source.read("m", "p", "frame/p.editor.html");
    const sent = engine.sent[0]!;
    expect(sent.type).toBe("machine.plugins.asset.read");
    engine.emitBinary({ header: { type: "plugin.asset.chunk", requestId: sent.requestId, machineId: "m", seq: 1, final: true }, payload: new Uint8Array([3, 4]) });
    engine.emitBinary({ header: { type: "plugin.asset.chunk", requestId: sent.requestId, machineId: "m", seq: 0, final: false }, payload: new Uint8Array([1, 2]) });
    expect(await pending).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
  it("rejects on the out-of-band error event for its requestId, and on timeout", async () => {
    const engine = fakeEngine();
    const source = createEnginePluginAssetSource(engine, { timeoutMs: 20 });
    const pending = source.read("m", "p", "icon.svg");
    engine.emitEvent({ type: "session.event", sessionId: "vcs", seq: -1, ts: "t", requestId: engine.sent[0]!.requestId, event: { kind: "error", data: { message: "nope" } } });
    await expect(pending).rejects.toThrow("nope");
    await expect(source.read("m", "p", "icon.svg")).rejects.toThrow(/timed out/);
  });
});
```

- [ ] **Step 2: Implement**

`pluginAssets.ts`:

```ts
/**
 * Package files -- a contribution's frame document, the icon -- read from the machine that holds
 * the package, through whatever source is installed: the engine in the app
 * (`plugins/pluginAssetClient.ts`), a fetch of the dev server's `/plugin-frames/<id>/<path>` under
 * the scenario harness. Cached for the page's life by (machine, plugin, version, path): a package
 * directory never changes under one version.
 */
export interface PluginAssetSource {
  read(machineId: string, pluginId: string, path: string): Promise<Uint8Array>;
}

export const PLUGIN_ASSET_SOURCE_MISSING = "no plugin asset source is installed";

let source: PluginAssetSource | undefined;
const cache = new Map<string, Promise<Uint8Array>>();

export function setPluginAssetSource(next: PluginAssetSource | undefined): () => void {
  source = next;
  cache.clear();
  return () => { if (source === next) { source = undefined; cache.clear(); } };
}

export function readPluginAsset(machineId: string, pluginId: string, version: string, path: string): Promise<Uint8Array> {
  const key = `${machineId}\u0000${pluginId}\u0000${version}\u0000${path}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const active = source;
  if (!active) return Promise.reject(new Error(PLUGIN_ASSET_SOURCE_MISSING));
  const pending = active.read(machineId, pluginId, path).catch((error: unknown) => { cache.delete(key); throw error; });
  cache.set(key, pending);
  return pending;
}

export async function readPluginAssetText(machineId: string, pluginId: string, version: string, path: string): Promise<string> {
  return new TextDecoder().decode(await readPluginAsset(machineId, pluginId, version, path));
}

export function resetPluginAssetsForTest(): void { source = undefined; cache.clear(); }
```

`pluginAssetClient.ts`: `createEnginePluginAssetSource(engine, { timeoutMs = 60_000 })` — mints a `requestId` with `randomPluginToken()`, subscribes `engine.onBinary` and `engine.onEvent` for the life of one read, collects chunks whose header `type === PLUGIN_ASSET_CHUNK && requestId` matches into a `Map<seq, Uint8Array>`, resolves on `final` with every `seq` from 0..n present (reject `"incomplete asset"` otherwise), rejects on a `session.event` with `kind === "error"` and the same `requestId` (message from `data.message`), rejects on timeout, caps the total at `PLUGIN_ASSET_MAX_BYTES`, and always unsubscribes. Refuse up front with `"this transport cannot carry plugin assets"` when `engine.canReceiveBinary() === false`. `engine.send` returning `false` rejects immediately.

`hostInstall.ts`: `const uninstallAssets = setPluginAssetSource(createEnginePluginAssetSource(engine));` in `installPluginHost`, undone in its `dispose`.

`scenarios/main.tsx`: after `resolvePluginFrameLoader()`, install

```ts
setPluginAssetSource({
  async read(_machineId, pluginId, path) {
    const response = await fetch(`/plugin-frames/${pluginId}/${path}`);
    if (!response.ok) throw new Error(`plugin asset ${pluginId}/${path}: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  },
});
```

Run both test files → PASS; `pnpm --filter @cadre/client exec tsc -b` clean.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src
git commit -m "feat(desktop): read a package's frame document and icon from its machine

One seam, two sources: the engine issues machine.plugins.asset.read and
reassembles the chunks; the scenario harness fetches the dev server's
copy. Cached per (machine, plugin, version, path)."
```

### Task 13: The pane builds a loader frame and hands it the package's document

**Files:**
- Create: `packages/client/src/workbench/pluginFrames.ts` (+ test)
- Delete: `packages/client/src/workbench/pluginBundles.ts` (+ test)
- Modify: `packages/client/src/workbench/pluginBridge.ts` (`attachPluginBridge`), `pluginPane.ts` (`PluginFrameController.reconcile/createFrame`), `packages/client/src/components/pluginProjects.ts`
- Test: `pluginFrames.test.ts`, `pluginBridge.test.ts`, `pluginPane.test.ts`

- [ ] **Step 1: `pluginFrames.ts` and its test**

```ts
/**
 * What a (plugin, contribution) frame is built from: the sandbox tokens by contribution kind, and
 * the package-relative document the manifest names. Replaces `pluginBundles.ts`'s literal URL
 * table: a frame's document now comes from the machine's package (`pluginAssets.ts`) through the
 * loader (`plugins/frameLoader.ts`), so nothing here is a URL and the manifest's `entry` is read --
 * as a file name inside the package the daemon itself validated, never as anything the host fetches.
 */
import type { MachinePluginStateMsg } from "@cadre/protocol";

/** Where the loader document is served from -- the one frame this build ships (`pluginFrameLoader.ts`). */
export const PLUGIN_FRAME_LOADER_URL = "/plugin-frames/plugin-frame-loader.html";

/**
 * `allow-scripts` for every frame and never `allow-same-origin`; `allow-downloads` for an editor,
 * which may save its exports from its own document. A widget gets nothing beyond scripts.
 */
export function pluginFrameSandbox(kind: "editor" | "widget"): string {
  return kind === "editor" ? "allow-scripts allow-downloads" : "allow-scripts";
}

/** The manifest's `frame/…html` for one editor/widget contribution, or `undefined`. */
export function pluginFrameEntry(plugin: MachinePluginStateMsg | undefined, contributionId: string): { kind: "editor" | "widget"; entry: string } | undefined {
  for (const c of plugin?.manifest.contributions ?? []) {
    if ((c.kind === "editor" || c.kind === "widget") && c.id === contributionId) return { kind: c.kind, entry: c.entry };
  }
  return undefined;
}
```

Test: sandbox by kind; `pluginFrameEntry` finds an editor, a widget, ignores a service/theme with the same id, and answers `undefined` for an unknown roster. Delete `pluginBundles.ts` and its test; fix importers (`pluginPane.ts`, `pluginProjects.ts`, `pluginFrameLoader.ts` if it still imports a constant, the `ASEPRITE_*` dev-only frame — the aseprite fixture is now a `testOnly` package built only under `CADRE_PLUGIN_TEST_FRAMES=1`; its dev-only special cases in `pluginPane.ts:264` stay).

`pluginProjects.ts`: replace `pluginBundleUrl(action.pluginId, action.contributionId) !== undefined` with `pluginFrameEntry(machine?.plugins?.find((p) => p.manifest.id === action.pluginId), action.contributionId) !== undefined`.

- [ ] **Step 2: The bridge hands the document over before `init`**

`attachPluginBridge(iframe, identity, canWrite, options)` gains `options.document?: string` and `options.onBlocked?: (reason: string) => void`, and `PLUGIN_BRIDGE_LOADED_TIMEOUT_MS = 10_000`. In `onLoad`, on the **first** load, when `options.document` is set: instead of building the channel immediately,

```ts
const contentWindow = iframe.contentWindow;
if (!contentWindow) return;
let settled = false;
const onLoaded = (event: MessageEvent) => {
  if (event.source !== contentWindow) return;
  const data = event.data as { type?: unknown; error?: unknown } | null;
  if (!data || data.type !== PLUGIN_FRAME_LOADED_MESSAGE) return;
  window.removeEventListener("message", onLoaded);
  clearTimeout(loadedTimer);
  if (settled || disposed) return;
  settled = true;
  if (typeof data.error === "string") { options.onBlocked?.(`the plugin's document failed to load`); return; }
  grantChannel();   // the existing channel + init block, extracted into a local function
};
const loadedTimer = setTimeout(() => {
  window.removeEventListener("message", onLoaded);
  if (!settled && !disposed) { settled = true; options.onBlocked?.("the plugin's document did not load in time"); }
}, PLUGIN_BRIDGE_LOADED_TIMEOUT_MS);
window.addEventListener("message", onLoaded);
contentWindow.postMessage({ type: PLUGIN_FRAME_DOCUMENT_MESSAGE, html: options.document }, "*");
```

(`dispose` also removes `onLoaded` and clears the timer.) The loader's error text is **not** forwarded — `onBlocked` gets a fixed sentence — for the reason `PLUGIN_BRIDGE_GENERIC_FAILURE` gives. Without `options.document` the behaviour is exactly today's (tests that attach a bare frame keep passing).

Tests in `pluginBridge.test.ts` (jsdom; the existing attach tests show how an iframe `load` is simulated): with `document` set, the first `load` posts a `cadre-plugin-bridge.document` message and **no** `init`; a `loaded` reply from the frame's window then produces `init` with one port; a `loaded` carrying `error` calls `onBlocked` and grants nothing; no reply within the timeout (use fake timers) calls `onBlocked`.

- [ ] **Step 3: The pane**

`PluginFrameController.reconcile` after the `status === "enabled"` gate:

```ts
if (!this.host || this.iframe || this.loadingDocument) return;
const plugin = machinePlugin(target.machineId, target.pluginId);
const frame = pluginFrameEntry(plugin, target.contributionId);
if (frame === undefined) return;                       // no document, no frame: as before
const loader = pluginFrameLoaderState();
if (loader.kind === "blocked") return;
if (loader.kind === "pending") { /* the existing awaiting pattern, renamed awaitingLoader */ return; }
const version = plugin!.manifest.version;
this.loadingDocument = true;
void readPluginAssetText(target.machineId, target.pluginId, version, frame.entry).then((html) => {
  this.loadingDocument = false;
  if (this.disposed || this.target !== target || this.iframe) return;
  this.createFrame(target, frame.kind, loader.srcdoc, html);
}, () => {
  this.loadingDocument = false;
  this.showNotice("This plugin's editor could not be loaded from its machine.");
});
```

`createFrame(target, kind, loaderSrcdoc, html)`: `sandbox = pluginFrameSandbox(kind)`; `attachPluginBridge(iframe, identity, () => canWriteNow(target), { document: html, onBlocked: (reason) => this.showNotice(reason), ...existing options })`; `iframe.srcdoc = loaderSrcdoc`. `showNotice` is the existing reload-notice code factored into a method taking the text. `teardownFrame` also clears `loadingDocument`.

`pluginPane.test.ts`: the existing frame tests set the asset-origin state and expect an iframe; update them to set the loader state, install a `PluginAssetSource` stub returning a document, seed the roster with a manifest whose contribution has `entry: "frame/x.html"`, and assert (a) the iframe is created with `srcdoc` = the loader document, (b) a missing asset shows the notice and creates no frame, (c) a roster with no entry for the contribution creates nothing.

Run: `pnpm --filter @cadre/client exec vitest run src/workbench` → PASS; `tsc -b` clean.

- [ ] **Step 4: Commit**

```bash
git add -A packages/client/src
git commit -m "feat(desktop): open plugin editors through the loader frame

The pane reads the contribution's document from its machine, builds the
one hashed loader frame, and the bridge hands the document over and
grants the port only after the loader reports it ran. pluginBundles.ts
and its literal URL table are gone."
```

---

### Task 14: Unregistered bridge methods forward to the daemon

**Files:**
- Modify: `packages/client/src/workbench/pluginBridge.ts` (`PluginBridgeSession.handle`, line ~614)
- Test: `pluginBridge.test.ts`

- [ ] **Step 1: Failing test**

```ts
it("forwards an unregistered method as a plugin.call when the plugin declares a service, and refuses otherwise", async () => {
  const call = vi.fn(async () => ({ answered: true }));
  setPluginHostRuntime({ ...stubRuntime(), call });                       // the file's existing runtime stub helper
  setMachinePlugins("m", [{ manifest: manifestWith({ kind: "service", id: "p.service", name: "S", runtime: "node", entry: "service/s.mjs", methods: [{ name: "status", access: "read" }] }), enabled: true }]);
  const session = new PluginBridgeSession(identity({ pluginId: "p", contributionId: "p.editor", machineId: "m" }), () => true);
  const answered = await session.handle(request({ method: "status", params: { a: 1 } }));
  expect(answered).toMatchObject({ type: "cadre-plugin-bridge.result", result: { answered: true } });
  expect(call).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "p", contributionId: "p.editor" }), "status", { a: 1 });

  setMachinePlugins("m", [{ manifest: manifestWith(), enabled: true }]);   // no service contribution
  const refused = await session.handle(request({ method: "status" }));
  expect(refused).toMatchObject({ type: "cadre-plugin-bridge.error", message: 'no handler registered for "status"' });
});
```

(Use the file's existing helpers for identity/request construction; `manifestWith` builds a minimal valid manifest with the given extra contribution.)

- [ ] **Step 2: Implement**

At the `if (!registration)` line:

```ts
const registration = getPluginBridgeMethod(...) ?? forwardingRegistration(request);
if (!registration) return this.reject(request, `no handler registered for "${request.method}"`);
```

with

```ts
/**
 * A plugin with no client code of its own: an unregistered method becomes a `plugin.call` to the
 * machine's daemon, which enforces the manifest's method whitelist. Only for a plugin whose roster
 * entry declares a service; JSON in, JSON out, within the envelope ceiling (spec 2026-09-08 §3.4).
 */
function forwardingRegistration(request: PluginBridgeCallRequest): PluginBridgeMethodRegistration | undefined {
  const plugin = machinePlugin(request.machineId, request.pluginId);
  if (!plugin?.manifest.contributions.some((c) => c.kind === "service")) return undefined;
  return {
    handler: (params, identity) => requirePluginHostRuntime().call(identity, request.method, params),
  };
}
```

Write refusal is the daemon's (its authorizer answers `read-only-role`), so no `requiresWrite` here.

Run the bridge tests → PASS.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/workbench/pluginBridge.ts packages/client/src/workbench/pluginBridge.test.ts
git commit -m "feat(desktop): forward a frame's unregistered methods to its service

A plugin whose manifest declares a service needs no client TypeScript:
the bridge sends the call to the daemon, whose whitelist decides."
```

---

### Task 15: The roster's new shape across the client

**Files:**
- Modify: `packages/client/src/store/controller.ts` (the `MachinePluginsSnapshot` type near line 209 gains `broken`, `installing`), `packages/client/src/store/store.ts` / `context.ts` where `MachineRow.plugins` is typed (no change if it is `MachinePluginStateMsg[]`), `packages/client/src/scenarios/registry.tsx` (`BUNDLED_PLUGIN_ROSTER`), `packages/client/src/components/workspacePages/PluginStorePage.tsx` (render `broken` under a "Not loaded" heading; show `installed.source` as a *bundled* / *sideloaded* badge)
- Test: `controller.plugins.test.ts`, `PluginStorePage.test.tsx`, `scenarios` smoke

- [ ] **Step 1: The scenario roster imports the real manifests**

Replace the five hand-written manifests in `BUNDLED_PLUGIN_ROSTER` with JSON imports of `plugins/{asset-studio,desktop-pet,zero-theme,3d-previewer,ui-studio}/manifest.json` (as `godot-play` already is), each with `installed: { version: manifest.version, source: "bundled", installedAt: "2026-09-01T00:00:00Z", platform: "any" }`. Keep the `aseprite` entry with the same synthetic `installed`. Add a test in `packages/client/src/scenarios/registry.test.ts` (or the existing scenarios test file) that parses every entry of `BUNDLED_PLUGIN_ROSTER` with `MachinePluginState.safeParse` and expects success — the drift guard the hand-written copies never had.

- [ ] **Step 2: The controller carries `broken`**

`MachinePluginsSnapshot` gains `broken: MachinePluginBrokenMsg[]` (default `[]` when the event omits it) and the reducer stores it on the machine row as `pluginsBroken`. `controller.plugins.test.ts`: a `machine.plugins.result` with one `broken` entry lands on the row.

- [ ] **Step 3: The Store shows it**

`PluginStorePage.tsx`: below the installed strip, when `machine.pluginsBroken?.length`, a section titled `t("plugins.notLoaded")` ("Not loaded") listing `directory` and `reason` in monospace (no action yet — Uninstall arrives with plan 2). Each installed tile/card shows a small badge: `Bundled` for `installed?.source === "bundled"`, `Sideloaded` for `"url" | "path"`, nothing for `"registry"`. Add the two i18n keys to every locale file (`grep -rn "plugins.installed" packages/client/src/i18n` finds them). `PluginStorePage.test.tsx`: renders the Not loaded section from a `pluginsBroken` row; renders `Bundled` on a bundled tile.

Run: `pnpm --filter @cadre/client exec vitest run src/store/controller.plugins.test.ts src/components/workspacePages src/scenarios` → PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/client/src
git commit -m "feat(desktop): show where each plugin came from and what failed to load

The scenario roster is the real manifests, schema-checked; the Store
badges bundled and sideloaded packages and lists directories the daemon
could not load."
```

### Task 16: Icons come from the package

**Files:**
- Modify: `packages/client/src/components/pluginIcon.tsx` (+ test)

- [ ] **Step 1: Failing test**

```tsx
it("renders the package's icon.svg from the asset source and falls back to the kind glyph", async () => {
  setPluginAssetSource({ read: async () => new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><circle/></svg>') });
  render(<PluginIcon machineId="m" plugin={{ manifest: manifestWith({ icon: "icon.svg" }), enabled: true, installed: bundled("1.0.0") }} />);
  await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", expect.stringMatching(/^blob:/)));
  render(<PluginIcon machineId="m" plugin={{ manifest: manifestWith({}), enabled: true }} />);
  expect(screen.getAllByTestId("plugin-icon-fallback").length).toBe(1);
});
```

(jsdom lacks `URL.createObjectURL`; stub it in the test as `vi.fn(() => "blob:test")`.)

- [ ] **Step 2: Implement**

`PluginIcon` takes `{ machineId, plugin }`; when `plugin.manifest.icon` is set it calls `readPluginAsset(machineId, id, version, icon)` in an effect, builds a blob URL (`image/svg+xml` or `image/png` by extension), renders `<img src alt="">` inside the existing tone wrapper, and revokes the URL on unmount; while loading or on failure it renders the kind fallback (`editor` → `LayoutPanelLeft`, `widget` → `AppWindow`, `theme` → `Paintbrush`, `service` → `Cog`, else `Puzzle`) with `data-testid="plugin-icon-fallback"`. Delete the six custom `createLucideIcon` glyphs and the per-id `icons`/`tones` maps; tones become a hash of the id (the pre-#626 `toneOf`, restored — it colours a stranger's package too). Update the three call sites (`PluginSidebar.tsx`, `PluginStorePage.tsx`, `pluginHeaderActions`/session header) to pass `machineId` and the roster entry.

Run: `pnpm --filter @cadre/client exec vitest run src/components` → PASS.

- [ ] **Step 3: Screenshot check**

Run: `pnpm --filter @cadre/client screenshots` and Read `packages/client/screenshots/` for the plugin-store scenario: the six tiles show their SVG glyphs.

- [ ] **Step 4: Commit**

```bash
git add packages/client/src
git commit -m "feat(desktop): draw plugin icons from each package's icon file

The per-id glyph table goes; a package names icon.svg or icon.png and
the Store, sidebar and header read it from the machine, falling back to
a glyph for the contribution kind."
```

---

### Task 17: e2e — the CSP spec, the frame specs, and the real-daemon specs

**Files:**
- Modify: `packages/client/e2e/csp.spec.ts` (header comment: `script-src … blob:`, the loader is the hashed frame; the isolated-origin case sets the loader state), `e2e/packaged.spec.ts` (same rename), `e2e/plugin-editor.spec.ts`, `plugin-editor-remote.spec.ts` (sandbox assertion is per kind — unchanged for editors), every spec that opened a plugin frame (they now wait for `[data-cadre-plugin-document="loaded"]`, which the bridge sets only after `loaded`; check `_plugin-menu.ts`)
- Test: `pnpm --filter @cadre/client test:e2e`

- [ ] **Step 1: Update `csp.spec.ts`**

- The header's `frame-src 'none'` paragraph: add "and `script-src … blob:`: the loader frame runs a package's inline modules as `blob:` imports (spec 2026-09-08 §3.3); a `blob:` script needs script already running to exist, so it admits nothing the hash list does not."
- Its "policy enforced vs none" comparison must still open Asset Studio and see the frame's document — with the loader now between, the assertion that the frame *ran* is `[data-cadre-plugin-document="loaded"]` on the iframe. Add one assertion: under the enforced policy with `blob:` **removed** from `script-src`, the frame never reaches `loaded` (this is the falsification of the CSP change).

- [ ] **Step 2: Run the whole e2e suite**

Follow the repo's rules (memory: start vite on :3100 yourself; a fresh worktree needs `pnpm --filter @cadre/client build` first; `CADRE_TEST_BINARY` only if the binary is newer than every `.rs`). Run: `pnpm --filter @cadre/client test:e2e`. Expected: green, except the known-flaky `plugin-pbr-animation` swings (memory `pbr-animation-e2e-flaky`), which are re-run alone before being believed.

The real-daemon specs (`plugin-real-daemon.spec.ts`, `plugin-ui-studio-real-daemon.spec.ts`) are the proof that (a) the daemon serves frames from `plugins/*/dist`, (b) UI Studio's calls reach the generic router and its real `service.mjs` through the shared IPC helper. If `plugin-ui-studio-real-daemon` fails, read the daemon log for the router's refusal before touching anything.

- [ ] **Step 3: Commit**

```bash
git add packages/client/e2e
git commit -m "test(desktop): prove the loader frame under the shipped policy

The CSP spec now shows a plugin document runs with blob: in script-src
and does not without it; the frame specs wait for the loader's own
loaded signal."
```

---

### Task 18: Full verification and the plan-1 review gate

- [ ] **Step 1: Every suite**

```sh
cd crates && CADRE_LIVE_RELAY=skip cargo test --workspace --locked --no-fail-fast
cd ../ && pnpm test
pnpm --filter @cadre/client test:e2e
cd services/api && go test ./...
```

All green (modulo the documented relay skip). Then `cargo clippy --workspace -- -D warnings` and `pnpm -r lint` if the repo defines it.

- [ ] **Step 2: Mutation checks (memory: verify tests fail without the fix)**

Break each of these and watch the named test go red, then restore:
1. `packages.rs`: make `load_roster` skip the installed root → `bundled_and_installed_roots_are_both_loaded…` red.
2. `node_service.rs`: drop the `method.secrets` check (always `None`) → `a_method_declared_with_secrets…` red.
3. `frameLoader.ts`: remove the `src=` refusal → `planDocument` test red.
4. `tauri.conf.json`: remove `blob:` → the csp spec's new case red.

- [ ] **Step 3: Grep for leftovers**

```sh
grep -rn "bundled_manifests\|pluginBundles\|pluginAssetOrigin\|ui_studio::\|build-plugin-frames\|PLUGIN_BUNDLE_IDS" crates packages plugins --include=*.rs --include=*.ts --include=*.tsx --include=*.mjs --include=*.json | grep -v node_modules | grep -v "/dist"
```

Expected: nothing (or only historical comments you deliberately kept — list them in the PR).

- [ ] **Step 4: Review loop, then open the PR — unmerged**

Per CLAUDE.md: own review pass (spec-compliance and code-quality), then pipe `git diff main...HEAD` into Codex at the absolute path with the review prompt from the "Codex cannot reach the filesystem" section, triage every finding in writing, fix, re-run the affected suites. Open the PR with `gh pr create` against `main`, description naming the review route and the WebKit proof result. **Do not merge** — the user asked for the PRs to be held.

---

## Self-review against the spec

- §1.1 layout, HTML frames, `service/` — Tasks 2, 3, 10. `.zip`/`.tgz` unpacking — plan 2 (the `zip` dependency move is Task 5).
- §1.2 manifest — Task 1; built-ins — Task 2. `native` refusal at install — plan 2. §1.3 rename — plan 3.
- §2.1 two roots, shadowing, broken list, `CADRE_PLUGIN_ROOT`/checkout discovery, enable-bit semantics — Tasks 5, 6.
- §2.2 install — plan 2. §2.3 `asset.read` — Task 9; `install`/`uninstall` — plan 2.
- §2.4 generic router, UI Studio converted, launcher from the package, shared JS IPC — Tasks 7, 8, 10.
- §2.5 Tauri shell recognises the bundle directory — Task 3; `pick_plugin_archive` — plan 2.
- §3.1 sandbox by kind — Task 13. §3.2 `pluginAssets` — Task 12. §3.3 loader + `blob:` + handshake + WebKit proof — Tasks 0, 11, 13. §3.4 generic forward — Task 14.
- §3.5 Store: badges and Not loaded — Task 15; the rest — plans 2/3. Icons — Task 16.
- §5 build — Task 3. §6 tests — every task; e2e — Task 17.

Types used consistently: `PackageRoots { bundled, state_dir }`, `LoadedPackage { manifest, dir, installed, shadowed }`, `ServiceEntry { script, cwd }`, `ServiceLocator`, `ServiceSpec`/`MethodSpec`, `RosterView { plugins, broken }`, `PluginAssetSource.read(machineId, pluginId, path)`, `readPluginAsset(machineId, pluginId, version, path)`, `PLUGIN_FRAME_DOCUMENT_MESSAGE` / `PLUGIN_FRAME_LOADED_MESSAGE`, `attachPluginBridge(..., { document, onBlocked })`, `pluginFrameEntry(plugin, contributionId) → { kind, entry }`.
