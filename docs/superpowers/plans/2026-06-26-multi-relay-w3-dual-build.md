# W3 — Shared Codebase / Dual Build Target Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development / executing-plans. Coding dispatched to Codex (`gpt-5.5`) with two-stage Claude review. Steps use `- [ ]`.

**Goal:** Build the one `@cadre/client` React app to two targets — the existing Tauri webview and a browser bundle served by the relay (full client incl. live sessions) — behind a small `Platform` abstraction selected at build time.

**Architecture:** A `Platform` interface wraps the handful of Tauri-only calls (theme file I/O, local FS, app version, open-external, whether a Local daemon context exists). `platform.tauri.ts` keeps today's behavior; `platform.web.ts` provides browser equivalents/no-ops. `platform/index.ts` selects the impl via a Vite build define (`CADRE_TARGET`). A Vite `web` mode emits `dist/web`, which the relay already serves (`@fastify/static` + SPA fallback when `WEB_ROOT`/`webRoot` is set — verified in `relay/src/app.ts:1382` + `server.ts:26`). Transport (`@cadre/transport/client`, `createBrowserPeer`) and storage (localStorage) are already browser-safe.

**Tech stack:** React+TS, Vite, vitest, Fastify (`@fastify/static` already a relay dep).

---

## Current Tauri-only surfaces (from code map — what Platform must cover)
- `src/fs/local.ts:6-40` — local FS via `@tauri-apps/plugin-fs` (guarded by `isTauri()`).
- `src/theme/tauriThemes.ts:5-50` — read/write user theme JSON in the app config dir.
- `src/components/settings/AboutSettings.tsx:16` — `getVersion()` from `@tauri-apps/api/app`.
- `src/main.tsx:22` — calls `tauriThemeReader()` directly (throws on web → must go through platform).
- `src/components/AccountMenu.tsx:48` / `LoginPanel.tsx:52` — open external URL (already `window.open`, browser-safe; route through platform for consistency).
- Browser-safe already: PathPicker (daemon RPC), localStorage, socket.io/WebRTC transport.

---

## File structure
- Create `src/platform/types.ts`, `platform.tauri.ts`, `platform.web.ts`, `index.ts`, `context.tsx`.
- Modify `src/main.tsx`, `src/theme/tauriThemes.ts` (split pure type from Tauri impl), `src/fs/local.ts`, `src/components/settings/AboutSettings.tsx`, `src/components/AccountMenu.tsx`, `src/components/WorkspaceRail.tsx` (gate Local entry by `platform.hasLocalDaemon`).
- Modify `vite.config.ts` + `package.json` (`build:web`).
- Add `src/platform/platform.test.ts`, and a relay serving test if absent.

Conventions: ASCII, `.js` suffixes, no static `@tauri-apps/*` imports in `platform.web.ts` (dynamic-import only in `platform.tauri.ts`, so the web bundle never pulls Tauri modules).

---

## Task 1: Platform interface + impls + provider

**Files:** create `platform/types.ts`, `platform.tauri.ts`, `platform.web.ts`, `index.ts`, `context.tsx`, `platform.test.ts`.

- [ ] **Step 1 (failing test):** `platform.test.ts` imports `webPlatform` from `platform.web.js` and asserts: `kind === "web"`, `hasLocalDaemon === false`, `await getAppVersion()` returns a non-empty string (e.g. `"web"`), `themeReader()` returns null, `await createLocalFileSystem("/x")` returns null, `openExternal` is a function.

- [ ] **Step 2:** `pnpm --filter @cadre/client test -- platform` → FAIL.

- [ ] **Step 3 (implement):**
  `types.ts`:
  ```ts
  import type { FileSystem } from "../fs/types.js"; // confirm the FileSystem interface location from fs/local.ts
  import type { ThemeFileReader } from "../theme/tauriThemes.js"; // export the reader type from there
  export interface Platform {
    kind: "tauri" | "web";
    hasLocalDaemon: boolean;
    getAppVersion(): Promise<string>;
    themeReader(): ThemeFileReader | null;
    exportTheme(name: string, json: string): Promise<void>;
    createLocalFileSystem(root: string): Promise<FileSystem | null>;
    openExternal(url: string): void;
  }
  ```
  `platform.web.ts`: `kind:"web"`, `hasLocalDaemon:false`, `getAppVersion: async () => "web"`, `themeReader: () => null`, `exportTheme: async () => {}` (or trigger a browser download via Blob), `createLocalFileSystem: async () => null`, `openExternal: (url) => { window.open(url, "_blank"); }`. NO `@tauri-apps` imports.
  `platform.tauri.ts`: move the existing Tauri logic here — `getAppVersion` calls `@tauri-apps/api/app` getVersion; `themeReader` returns `tauriThemeReader()`; `exportTheme` uses the existing `exportTheme` in tauriThemes; `createLocalFileSystem` calls the existing `createLocalFileSystem`; `openExternal` `window.open` (or Tauri opener). `hasLocalDaemon:true`.
  `index.ts`: select impl by build define — `export const platform: Platform = (typeof CADRE_TARGET !== "undefined" && CADRE_TARGET === "web") ? webPlatform : tauriPlatform;` (declare `CADRE_TARGET` via Vite `define`; add a `declare const CADRE_TARGET: string;` ambient). Default to tauri when undefined.
  `context.tsx`: `PlatformProvider` (value defaults to `platform`) + `usePlatform()` hook.

- [ ] **Step 4:** test PASS; `typecheck`.

- [ ] **Step 5 (commit):** `feat(desktop): add platform abstraction with tauri/web implementations`

---

## Task 2: Route consumers through platform (fix web crash)

**Files:** modify `main.tsx`, `theme/tauriThemes.ts` (extract `ThemeFileReader` type + keep tauri impl), `fs/local.ts`, `AboutSettings.tsx`, `AccountMenu.tsx`, `WorkspaceRail.tsx`.

- [ ] **Step 1 (failing test):** a jsdom test that imports `main`-level theme bootstrap with the web platform and asserts it does NOT throw (today `tauriThemeReader()` throws off-Tauri). Concretely, test `loadUserThemes(platform.themeReader(), ...)` is a no-op when reader is null. Adjust to the real `loadUserThemes` signature.

- [ ] **Step 2:** run → FAIL or compile error.

- [ ] **Step 3 (implement):** `main.tsx` imports `platform` and wraps `<PlatformProvider>`; replaces the direct `tauriThemeReader()` call with `platform.themeReader()` (null → skip user-theme load). `AboutSettings.tsx` reads version via `usePlatform().getAppVersion()`. `fs/local.ts` consumers go through `platform.createLocalFileSystem`. `AccountMenu.tsx` "Open web dashboard" uses `platform.openExternal`. `WorkspaceRail.tsx` renders the Local entry only when `usePlatform().hasLocalDaemon`. Keep `theme/tauriThemes.ts` exporting the `ThemeFileReader` type + tauri impl (imported only by `platform.tauri.ts`).

- [ ] **Step 4:** `pnpm --filter @cadre/client test` (full) + `typecheck` PASS.

- [ ] **Step 5 (commit):** `feat(desktop): route tauri-only calls through the platform abstraction`

---

## Task 3: Vite web build target

**Files:** modify `vite.config.ts`, `package.json`.

- [ ] **Step 1:** in `vite.config.ts`, read `process.env.CADRE_TARGET` (default `"tauri"`); set `define: { CADRE_TARGET: JSON.stringify(target) }`; when `target === "web"`, set `build.outDir = "dist/web"` and `build.emptyOutDir = true`. Keep the existing ASCII esbuild + entry config for both.
- [ ] **Step 2:** add scripts: `"build:web": "CADRE_TARGET=web vite build"` (use cross-env-free env since the repo runs bash; confirm other scripts' style) and keep `"build"` as the tauri build.
- [ ] **Step 3:** run `pnpm --filter @cadre/client build:web`; confirm `packages/client/dist/web/index.html` exists and the bundle has no `@tauri-apps` chunk (grep the output for `__TAURI`).
- [ ] **Step 4 (commit):** `build(desktop): add vite web build target emitting dist/web`

---

## Task 4: Verify relay serves the web bundle

**Files:** `packages/relay` — likely no code change (serving exists at `app.ts:1382`); add a test if missing.

- [ ] **Step 1 (test):** in the relay test suite, build the app with `buildApp({ ...deps, webRoot: <a temp dir containing an index.html> })` and `app.inject({ method: "GET", url: "/" })`; assert 200 + the index.html body; assert `GET /login` also returns index.html (SPA fallback). If such a test already exists, extend it for `/` ; otherwise add `app.web.test.ts`.
- [ ] **Step 2:** confirm `server.ts` `WEB_ROOT` default resolves to the client's `dist/web` in a deployed layout, or document the env to point at it. (Deploy Dockerfile wiring to `pnpm build:web` then set `WEB_ROOT` is noted but the compose/Docker change is optional/out-of-scope unless trivial.)
- [ ] **Step 3:** `pnpm --filter cadre-relay test` + `typecheck` PASS.
- [ ] **Step 4 (commit):** `test(relay): cover static web bundle serving + SPA fallback`

---

## Self-review notes
- **Spec coverage (W3 / §5):** Platform interface (T1), consumers routed + Local gated by platform (T2), Vite web target (T3), relay serving verified (T4 — serving itself pre-existed). Build-time selection via `CADRE_TARGET` define (D5). Live sessions: no work needed — transport/crypto already browser-safe (code map §6).
- **Type consistency:** `Platform` members fixed in T1 and consumed in T2; `CADRE_TARGET` define added in T3 matches the ambient in `index.ts`.
- **Deferred:** browser theme export as a real download; Docker/compose web-bundle build step (note only).
