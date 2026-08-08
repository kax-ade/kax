# U4: Device Flow + Web UI + Login Surfaces — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans`. **In autonomous mode** each coding task is dispatched to **Codex** (`mcp__codex__codex`, `model: gpt-5.5`, `sandbox: danger-full-access`, `approval-policy: never`, `cwd` = repo root); Claude does the two-stage review.

**Goal:** Implement §4 D4 ("browser device-authorization flow, RFC 8628 style") plus §6 ("web auth surface") and the desktop GUI login screen called out under U4 in §9. End state: a CLI/desktop client can request an authorization, open a browser to log in (existing email/password or new register), poll until the user approves the request, then receive a normal `{token, refreshToken, userId, deviceId}` pair. The relay serves a minimal Vite + React bundle at `/login`, `/register`, `/verify`, `/device`.

**Architecture:**
- New `DeviceAuthRequest` table for the open/pending requests.
- Three new REST endpoints: `POST /auth/device/start`, `POST /auth/device/poll`, `POST /auth/device/approve`. The first two are unauthenticated; the third requires a logged-in user (bearer JWT).
- Web bundle in `packages/relay/web/` (small Vite project) built to static assets, served by Fastify via `@fastify/static` from `packages/relay/dist/web/`.
- CLI `cadre login` (no `--key`) opens the verification URL and polls.
- Desktop `LoginPanel` mounts when `relayUser` is unset and runs the same browser flow against the configured relay.

**Out of scope:** OAuth/SSO; OS-level browser opener fallback beyond `open` / `Tauri shell.open`; logout flow inside the web UI (browser stays logged in via refresh token; the CLI/desktop sees its own tokens).

**Tech Stack:** `@fastify/static` (new dep), `vite` + `react` + `react-dom` for the web bundle (devDeps), Playwright for screenshot verification of the desktop login. Reuse zod from `@cadre/protocol`.

**Defaults (§12):** request TTL = 600 s; poll `interval = 5` s. User-code = 8 base32 chars (no `0/1/I/O`).

---

## File map

**Create**
- `packages/relay/web/index.html`
- `packages/relay/web/src/main.tsx`
- `packages/relay/web/src/App.tsx`
- `packages/relay/web/src/pages/Login.tsx`
- `packages/relay/web/src/pages/Register.tsx`
- `packages/relay/web/src/pages/Verify.tsx`
- `packages/relay/web/src/pages/Device.tsx`
- `packages/relay/web/src/api.ts`
- `packages/relay/web/vite.config.ts`
- `packages/relay/web/tsconfig.json`
- `packages/relay/web/package.json`  (workspace package, name `@cadre/relay-web`)
- `packages/relay/src/device-auth.routes.test.ts`
- `packages/client/src/components/LoginPanel.tsx`
- `packages/client/src/components/LoginPanel.test.tsx`
- (new GUI scenario for the login screen — added to `packages/client/src/scenarios/registry.tsx`)

**Modify**
- `packages/protocol/src/relay.ts` — `DeviceAuthStartRequest`/`Response`, `DeviceAuthPollRequest`/`Response`, `DeviceAuthApproveRequest`
- `packages/relay/prisma/schema.prisma` — `DeviceAuthRequest`
- `packages/relay/src/store.ts`, `store-prisma.ts`, `store.test.ts` — new row + methods
- `packages/relay/src/app.ts` — the three new device-flow routes; serve `/web` static if the bundle exists
- `packages/relay/src/server.ts` — point `@fastify/static` at the built bundle
- `packages/relay/package.json` — add `@fastify/static`
- `packages/cli/src/cli.ts` — `cadre login` (no flag) opens a browser flow
- `packages/client/src/App.tsx` (or wherever `relayUser === undefined` is handled) — mount `LoginPanel`

---

### Task 1: Protocol schemas

Append to `packages/protocol/src/relay.ts`:

```ts
// ---- device auth flow (U4) ----
export const DeviceAuthStartRequest = z.object({
  deviceKind: DeviceKind,
  devicePublicKey: z.string().min(1).optional(),
});
export type DeviceAuthStartRequest = z.infer<typeof DeviceAuthStartRequest>;

export const DeviceAuthStartResponse = z.object({
  deviceCode: z.string(),         // raw; the client polls with this
  userCode: z.string(),           // shown to the human; entered on the verification page (or prefilled)
  verificationUrl: z.string(),    // `${WEB_BASE_URL}/device?user_code=…`
  interval: z.number().int().positive(),
  expiresAt: Timestamp,
});
export type DeviceAuthStartResponse = z.infer<typeof DeviceAuthStartResponse>;

export const DeviceAuthPollRequest = z.object({ deviceCode: z.string().min(1) });
export type DeviceAuthPollRequest = z.infer<typeof DeviceAuthPollRequest>;

export const DeviceAuthPollPending = z.object({ status: z.literal("authorization_pending") });
export const DeviceAuthPollDenied = z.object({ status: z.literal("denied") });
export const DeviceAuthPollExpired = z.object({ status: z.literal("expired") });
export const DeviceAuthPollOk = z.object({
  status: z.literal("ok"),
  token: z.string(),
  refreshToken: z.string(),
  userId: UserId,
  deviceId: z.string().optional(),  // present only when devicePublicKey was supplied at start
});
export const DeviceAuthPollResponse = z.discriminatedUnion("status", [
  DeviceAuthPollPending, DeviceAuthPollDenied, DeviceAuthPollExpired, DeviceAuthPollOk,
]);
export type DeviceAuthPollResponse = z.infer<typeof DeviceAuthPollResponse>;

export const DeviceAuthApproveRequest = z.object({ userCode: z.string().min(1) });
export type DeviceAuthApproveRequest = z.infer<typeof DeviceAuthApproveRequest>;
```

Round-trip tests + commit:

```
git commit -m "feat(protocol): add U4 device auth schemas"
```

---

### Task 2: Prisma schema + migration

Add to `packages/relay/prisma/schema.prisma`:

```prisma
model DeviceAuthRequest {
  id              String   @id @default(cuid())
  deviceCodeHash  String   @unique
  userCode        String   @unique
  status          String   // "pending" | "approved" | "denied" | "consumed"
  deviceKind      String
  devicePublicKey String?
  userId          String?
  expiresAt       DateTime
  createdAt       DateTime @default(now())

  @@index([userCode])
}
```

Apply migration (use the `migrate diff` / `migrate deploy` fallback as before). Commit standalone with the "typecheck red until next" note.

```
git commit -m "feat(relay): U4 schema — DeviceAuthRequest model"
```

---

### Task 3: Store layer

In `packages/relay/src/store.ts`:

```ts
export type DeviceAuthStatus = "pending" | "approved" | "denied" | "consumed";

export type DeviceAuthRequestRow = {
  id: string;
  deviceCodeHash: string;
  userCode: string;
  status: DeviceAuthStatus;
  deviceKind: string;
  devicePublicKey?: string;
  userId?: string;
  expiresAt: number;
  createdAt: number;
};
```

Interface methods:

```ts
createDeviceAuthRequest(input: {
  deviceCodeHash: string;
  userCode: string;
  deviceKind: string;
  devicePublicKey?: string;
  expiresAt: number;
}): Promise<DeviceAuthRequestRow>;
findDeviceAuthRequestByUserCode(userCode: string): Promise<DeviceAuthRequestRow | null>;
findDeviceAuthRequestByCodeHash(deviceCodeHash: string): Promise<DeviceAuthRequestRow | null>;
approveDeviceAuthRequest(id: string, userId: string, now: number): Promise<DeviceAuthRequestRow | null>;
denyDeviceAuthRequest(id: string, now: number): Promise<DeviceAuthRequestRow | null>;
consumeDeviceAuthRequest(id: string, now: number): Promise<DeviceAuthRequestRow | null>;
```

Implement in-memory and Prisma. Each state transition is atomic + idempotent on the same target state. Tests cover: create + lookup + approve + consume; double-approve → null; expired approve → null.

Verify in both stores; commit.

```
git commit -m "feat(relay): U4 store interface + impls for DeviceAuthRequest"
```

---

### Task 4: Relay routes — start / poll / approve

**Files:**
- Modify: `packages/relay/src/app.ts`
- Create: `packages/relay/src/device-auth.routes.test.ts`

Routes:

- `POST /auth/device/start` (no auth):
  1. zod-parse `DeviceAuthStartRequest`.
  2. Generate `deviceCode` (32 random bytes base64url) and a `userCode` (8 chars, alphabet `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`).
  3. Persist `DeviceAuthRequest` with `status:"pending"`, hashed device code, and `expiresAt = now + 600s`.
  4. Reply `{ deviceCode, userCode, verificationUrl: \`${webBaseUrl}/device?user_code=${userCode}\`, interval: 5, expiresAt }`.

- `POST /auth/device/poll` (no auth):
  1. zod-parse `DeviceAuthPollRequest`.
  2. Hash → `findDeviceAuthRequestByCodeHash`. If null OR expired → `{ status: "expired" }`.
  3. If `status === "denied"` → `{ status: "denied" }`.
  4. If `status === "approved"`:
     a. Mark consumed (`consumeDeviceAuthRequest`); if it returns null (already consumed by another poll) → `{ status: "expired" }` is fine.
     b. If `devicePublicKey` was supplied, create or reuse the `Device` row for that user+publicKey (idempotent path), capture `deviceId`.
     c. Issue access token + refresh token (same code path as `/auth/login`).
     d. Reply `{ status: "ok", token, refreshToken, userId, deviceId? }`.
  5. Otherwise → `{ status: "authorization_pending" }`.

- `POST /auth/device/approve` (bearer, `kind:"user"`):
  1. zod-parse `DeviceAuthApproveRequest`.
  2. `findDeviceAuthRequestByUserCode`. If null OR expired OR not pending → 400 `{ error: "invalid request" }`.
  3. `approveDeviceAuthRequest(id, principal.id, now)` — atomic transition pending → approved.
  4. Reply `{ ok: true }`.

Tests in `device-auth.routes.test.ts`:
- Happy path: start → approve (with a logged-in user) → poll → status ok with token.
- Poll-before-approve → `authorization_pending`.
- Approve twice → second is 400.
- Expired request → poll returns expired.
- `deviceKind:"desktop"` with `devicePublicKey` creates a Device row.

Verify + commit:

```
git commit -m "feat(relay): add /auth/device/start /poll /approve"
```

---

### Task 5: Static-file serving + `@fastify/static`

**Files:**
- Modify: `packages/relay/package.json` — add `@fastify/static: ^8.0.0`
- Modify: `packages/relay/src/app.ts` — add an optional `webRoot?: string` to `AppDeps`; if set, register `@fastify/static` at `/`, with `index: ["index.html"]` and SPA-friendly catch-all (history-fallback to `index.html`).
- Modify: `packages/relay/src/server.ts` — set `webRoot` from env (`WEB_ROOT` or default to `packages/relay/dist/web`).

Tests: add a small case in `app.test.ts` that asserts `app.inject({ method:"GET", url:"/" })` returns 200 and HTML **when `webRoot` is set to a tmp dir containing a stub `index.html`**.

Commit:

```
git commit -m "feat(relay): serve static web bundle via @fastify/static"
```

---

### Task 6: Web bundle skeleton (`packages/relay/web`)

**Files (create):**
- `packages/relay/web/package.json` — `@cadre/relay-web` (private; type module; `build: vite build --outDir ../dist/web`; `dev: vite`; devDeps: `vite ^5`, `@vitejs/plugin-react`, `react ^18`, `react-dom ^18`, `typescript`, `@types/react`, `@types/react-dom`).
- `packages/relay/web/vite.config.ts` — `defineConfig({ root: __dirname, build: { outDir: "../dist/web", emptyOutDir: true }, plugins: [react()] })`.
- `packages/relay/web/tsconfig.json` — extend `../tsconfig.json` (or stand alone with `module: ESNext`, `jsx: react-jsx`).
- `packages/relay/web/index.html` — script: `<script type="module" src="/src/main.tsx"></script>`.
- `packages/relay/web/src/main.tsx` — bootstraps React.
- `packages/relay/web/src/App.tsx` — tiny route switch reading `location.pathname` (no router dep — `<Login />`, `<Register />`, `<Verify />`, `<Device />`).
- `packages/relay/web/src/api.ts` — `fetchAPI`, `setToken`, `getToken` helpers (localStorage); minimal `loginEmail`, `registerEmail`, `verifyToken`, `approveDevice` wrappers.
- `packages/relay/web/src/pages/Login.tsx` — email + password form → `POST /auth/login`; on success stash token; on a `?next=/device` go to device.
- `packages/relay/web/src/pages/Register.tsx` — email + password + displayName form → `POST /auth/register`; on success: if no email verification required, navigate to `?next` or `/`; if required, show a "check your email" line.
- `packages/relay/web/src/pages/Verify.tsx` — reads `?token`, calls `GET /auth/verify`, shows success / error.
- `packages/relay/web/src/pages/Device.tsx` — reads `?user_code`; if not logged in (`!getToken()`), redirect to `/login?next=/device?user_code=…`; else show the code and an `Approve` button → `POST /auth/device/approve { userCode }`.

Keep styling minimal: a tiny CSS-in-document or one shared `<style>` block. No design dependencies; this is a self-hosted login.

Add to repo root: include `packages/relay/web` in `pnpm-workspace.yaml` if it isn't already (a glob `packages/*` usually covers it).

Build verification:

```
pnpm install
pnpm --filter @cadre/relay-web build
ls packages/relay/dist/web
```

Should print `index.html` and `assets/`. (You may need to commit `packages/relay/web/tsconfig.json` carefully so it doesn't get caught by the root `tsc -b`. If the workspace has root `tsc` projects, either exclude the web project from the root or give it its own `tsconfig.json` excluded from `tsc --noEmit -p tsconfig.json` runs.)

Tests: zero unit tests for now — visual verification is enough.

Commit:

```
git add packages/relay/web pnpm-workspace.yaml pnpm-lock.yaml
git commit -m "feat(relay): add minimal web bundle (login/register/verify/device)"
```

---

### Task 7: CLI `cadre login` (browser flow)

**Files:**
- Modify: `packages/cli/src/pair.ts` — add `runDeviceLogin({ relayUrl, configDir, fetchImpl, openBrowser })` which:
  1. Generates a fresh ed25519 keypair.
  2. `POST /auth/device/start { deviceKind: "cli", devicePublicKey: keyPair.publicKey }`.
  3. `openBrowser(verificationUrl)` (default: `import("open").then(o => o.default(url))`; on failure, log the URL).
  4. Polls `POST /auth/device/poll` every `interval` seconds.
  5. On `status:"ok"`, writes `user.json` with `{ relayUrl, userId, publicKey, secretKey, displayName }` (the `displayName` comes from the user; the relay doesn't return it — fall back to the user-supplied `--name` arg or the email-local-part if obtained, else `userId`).

- Modify: `packages/cli/src/cli.ts` — `cadre login <relay-url>` (no `--key`) dispatches to `runDeviceLogin`. Keep `--key` for the auth-key path from U3.

Tests: pair-style mocked fetch, fake browser opener, poll twice with pending-then-ok. Assert `user.json` is written.

Verify (`pnpm --filter cadre test && pnpm --filter cadre typecheck`) and commit:

```
git commit -m "feat(cli): cadre login browser device flow"
```

---

### Task 8: Desktop login screen

**Files:**
- Create: `packages/client/src/components/LoginPanel.tsx`
- Create: `packages/client/src/components/LoginPanel.test.tsx`
- Modify: `packages/client/src/App.tsx` (or `AppShell.tsx` — wherever the "no relay user yet" entry point is)
- Modify: `packages/client/src/scenarios/registry.tsx` — add a `login-panel` scenario

`LoginPanel.tsx` (props: `relayUrl?: string; fetchImpl?: typeof fetch; openBrowser?: (url: string) => void; onLogin?: (relayUser: RelayUser) => void`):
- Form for `relayUrl` (text input).
- "Sign in" button: generate ed25519 keypair; call `/auth/device/start` with `deviceKind: "desktop"`, `devicePublicKey`; show a `userCode` + a "open browser" link (uses `openBrowser` prop; default = `window.open`).
- Polls `/auth/device/poll`.
- On success: register the device via `/auth/devices` (with the bearer token); call `onLogin(relayUser)` (default = `setRelayUser`).

Tests: mocked `fetchImpl` + fake `openBrowser`; assert success calls `setRelayUser` with the right shape.

Scenario `login-panel`: render with a mock responder that auto-approves after one pending poll → screenshot must show the "code + open browser" step.

Verify:
- `pnpm --filter @cadre/client test`
- `pnpm --filter @cadre/client typecheck`
- `pnpm --filter @cadre/client screenshots` — read the new `login-panel.png` to confirm it renders.
- `pnpm --filter @cadre/client test:e2e`

Commit:

```
git commit -m "feat(desktop): add LoginPanel + login-panel scenario"
```

---

### Task 9: Close-out

- [ ] `pnpm -r typecheck` green.
- [ ] All relay+cli+client tests green; DB-backed relay tests green.
- [ ] e2e green.
- [ ] Two-stage self-review against §4 D4 and §6:
  - Device-flow ids: `deviceCode` is hashed at rest; `userCode` is visible-but-rate-limited (we don't rate-limit explicitly in U4; note this for future hardening).
  - The web bundle never sends `passwordHash` over the wire.
  - The desktop LoginPanel writes `relayUser` only after `status:"ok"`.
  - `cadre login` (no `--key`) and `cadre login --key K1` both work.

Mark U4 done. Move on to U6.
