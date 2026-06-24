# VCS Worktrees — Plan 6: Multi-Machine + Multi-Human Surfacing

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development / executing-plans. **Per CLAUDE.md, dispatch coding to Codex (`gpt-5.5`); Claude two-stage-reviews each batch.**

**Goal:** Add the **machine-aware** layer to the redesigned sidebar — show **machine badges** on projects, let **Add Project** pick a machine, dim **offline / unauthenticated** projects with a Reconnect / Sign-in affordance, surface a thin **Share** entry-point on each project's owning machine (reuses Phase 3R relay REST), and re-surface **presence avatars** beside named-session rows in the sidebar. No new daemon protocol — almost all of this is wiring existing store data (`machines`, `presence`, `relayUser`) into the new project/worktree/session UI.

**Architecture:**
The store already has `machines: Map<machineId, MachineInfo>` (from `registry.machine.online/offline`), `presence: Map<sessionId, PresenceViewer[]>`, and `relayUser` (the local relay identity). This plan layers UI components over that existing state. A new `<MachineBadge machineId>` component renders the machine name + online/offline dot (falls back to `"local"` text when the project's `machineId === "local"` or not in the machines map). The `<AddProjectRow>` (from Plan 4 Task 6) gains a machine `<select>` populated from `[..., {machineId: "local", name: "this machine"}]`. The `<ProjectBlock>` reads `machines.get(project.machineId)?.online ?? true` and applies a `opacity-60` className when offline. A new `<ShareDialog>` posts `{ userId, role }` to `${relayUrl}/machines/<id>/shares` using a JWT via the existing `relayAuthenticate` helper from `@cadre/transport`. Presence avatars use the same `viewers.find` machinery already in `SessionPanel.tsx` for the viewer row — a tiny `<PresenceAvatars sessionId>` component reads `s.presence.get(sessionId)` and stacks 2-letter chips next to the session row.

**Tech Stack:** TS ESM, React 18, zustand 5, `@cadre/protocol`, `@cadre/transport` (for `relayAuthenticate`), vitest + @testing-library/react.

**Capability gating recap:** No new VCS gates here — the work is multi-machine UI. The Share button is shown when a relayUser exists; failures from the relay (e.g. "not the owner") are surfaced inline. The Reconnect / Sign-in button (already in Plan 4 sidebar) is augmented in this plan with an offline-machine dim and a clearer affordance.

---

## Batch A — Machine badges + offline dim + machine-picking add-project (Tasks 1–2)

### Task 1: MachineBadge component + project-block machine surface

**Files:**
- Create: `packages/client/src/components/MachineBadge.tsx`
- Create: `packages/client/src/components/MachineBadge.test.tsx`
- Modify: `packages/client/src/components/WorkspaceSidebar.tsx`
- Modify: `packages/client/src/components/WorkspaceSidebar.test.tsx`

- [ ] **Step 1: Failing test** — `MachineBadge.test.tsx`:

```tsx
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { MachineBadge } from "./MachineBadge.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

function noop(): Controller { return {} as Controller; }

describe("MachineBadge", () => {
  it("shows the machine name + an online dot when present in the store", () => {
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-24T10:00:00Z" }]);
    render(<AppProvider value={{ store, controller: noop() }}><MachineBadge machineId="m-1" /></AppProvider>);
    expect(screen.getByText("dev-box")).toBeDefined();
    expect(screen.getByLabelText(/online/i)).toBeDefined();
  });

  it("shows the offline indicator when machine is offline", () => {
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "m-1", name: "dev-box", online: false, lastSeenAt: "2026-06-24T10:00:00Z" }]);
    render(<AppProvider value={{ store, controller: noop() }}><MachineBadge machineId="m-1" /></AppProvider>);
    expect(screen.getByLabelText(/offline/i)).toBeDefined();
  });

  it("renders 'local' verbatim when machineId === \"local\" and not in the machines map", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><MachineBadge machineId="local" /></AppProvider>);
    expect(screen.getByText("local")).toBeDefined();
  });

  it("falls back to the machineId itself when unknown to the store", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><MachineBadge machineId="m-mystery" /></AppProvider>);
    expect(screen.getByText("m-mystery")).toBeDefined();
  });
});
```

- [ ] **Step 2: Run → FAIL** (`pnpm --filter @cadre/client test MachineBadge`).

- [ ] **Step 3: Implement** `MachineBadge.tsx`:

```tsx
import { useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";

export function MachineBadge({ machineId }: { machineId: string }) {
  const machine = useSessionState((s) => s.machines.get(machineId));
  const label = machine?.name ?? machineId;
  const onlineState = machine ? (machine.online ? "online" : "offline") : "local";
  return (
    <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
      <span aria-label={onlineState} className={cn(
        "h-1.5 w-1.5 rounded-full",
        onlineState === "online" && "bg-emerald-500",
        onlineState === "offline" && "bg-muted-foreground/40",
        onlineState === "local" && "bg-foreground/40",
      )} />
      <span>{label}</span>
    </span>
  );
}
```

In `WorkspaceSidebar.tsx`, change `ProjectBlock` so the project header includes `<MachineBadge machineId={project.machineId} />` and the project block dims when offline:

```tsx
import { MachineBadge } from "./MachineBadge.js";
// ...
const machine = useSessionState((s) => s.machines.get(project.machineId));
const machineOffline = !!machine && !machine.online;
// ... in render:
<div className={cn("mb-2", machineOffline && "opacity-60")}>
  <div className="flex items-center justify-between gap-2 px-1 py-1">
    <span className="truncate text-xs font-medium">{project.name}</span>
    <div className="flex shrink-0 items-center gap-2">
      <MachineBadge machineId={project.machineId} />
      <span className="text-[10px] text-muted-foreground">{projectKind}</span>
      <button aria-label={`spawn in ${project.name}`} ... />
    </div>
  </div>
  ...
```

The existing `useSessionState` calls in `ProjectBlock` are inside a component body — adding one more is fine. `ProjectBlock` is currently called from inside `WorkspaceSidebar`, with all the data passed as props. Don't refactor away from prop-drilling; just add `const machine = useSessionState(...)` inside `ProjectBlock`.

- [ ] **Step 4: Test extension** — add to `WorkspaceSidebar.test.tsx`:

```tsx
it("shows a machine badge on each project header", () => {
  const store = createSessionStore(); seed(store);
  store.getState().setMachines([{ machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-24T10:00:00Z" }]);
  render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
  expect(screen.getByText("dev-box")).toBeDefined();
});

it("dims a project block when its machine is offline", () => {
  const store = createSessionStore(); seed(store);
  store.getState().setMachines([{ machineId: "m-1", name: "dev-box", online: false, lastSeenAt: "2026-06-24T10:00:00Z" }]);
  render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
  // The project name "cadre" must be inside an element whose nearest ancestor with the project-block role has opacity-60.
  const projectName = screen.getByText("cadre");
  const block = projectName.closest("div.mb-2");
  expect(block?.className).toMatch(/opacity-60/);
});
```

`seed(store)` in `WorkspaceSidebar.test.tsx` uses `machineId: "m-1"` for `gitProject`. Verify against the existing fixture.

- [ ] **Step 5: Run → PASS.**

- [ ] **Step 6: Commit** — `git commit -am "feat(client): machine badges + offline dim on project rows"`

### Task 2: AddProjectRow picks a machine

**Files:**
- Modify: `packages/client/src/components/WorkspaceSidebar.tsx` (the `AddProjectRow` inner component)
- Modify: `packages/client/src/components/WorkspaceSidebar.test.tsx`

- [ ] **Step 1: Failing test** — append:

```tsx
it("AddProjectRow picks a machine from the machines map (defaults to 'local')", () => {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-24T10:00:00Z" }]);
  const controller = noop();
  render(<AppProvider value={{ store, controller }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
  fireEvent.click(screen.getByText(/^Add project/i));
  fireEvent.change(screen.getByLabelText(/project machine/i), { target: { value: "m-1" } });
  fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
  fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));
  expect(controller.addProject).toHaveBeenCalledWith("m-1", "/repo");
});

it("AddProjectRow defaults to 'local' when no machine is picked", () => {
  const store = createSessionStore();
  const controller = noop();
  render(<AppProvider value={{ store, controller }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
  fireEvent.click(screen.getByText(/^Add project/i));
  fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
  fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));
  expect(controller.addProject).toHaveBeenCalledWith("local", "/repo");
});
```

- [ ] **Step 2: Run → FAIL.**

- [ ] **Step 3: Implement** — modify `AddProjectRow`:

```tsx
function AddProjectRow() {
  const controller = useController();
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  const [machineId, setMachineId] = useState("local");

  if (!open) {
    return (
      <button
        className="mb-2 w-full rounded border border-dashed border-border px-2 py-1 text-left text-xs text-muted-foreground hover:bg-accent"
        onClick={() => setOpen(true)}
      >
        Add project...
      </button>
    );
  }

  return (
    <div className="mb-2 rounded border border-border p-2">
      <select
        aria-label="project machine"
        className="mb-1 w-full rounded border border-border bg-background text-xs"
        value={machineId}
        onChange={(e) => setMachineId(e.target.value)}
      >
        <option value="local">this machine</option>
        {machines.map((m) => <option key={m.machineId} value={m.machineId}>{m.name}</option>)}
      </select>
      <input
        aria-label="project path"
        className="w-full bg-background text-xs outline-none"
        placeholder="/absolute/path"
        value={path}
        onChange={(e) => setPath(e.target.value)}
      />
      <div className="mt-1 flex justify-end gap-1">
        <button className="text-xs text-muted-foreground" onClick={() => { setOpen(false); setPath(""); setMachineId("local"); }}>Cancel</button>
        <button
          className="rounded bg-primary px-2 py-0.5 text-xs text-primary-foreground"
          onClick={() => {
            controller.addProject(machineId, path);
            setOpen(false);
            setPath("");
            setMachineId("local");
          }}
        >
          Add
        </button>
      </div>
    </div>
  );
}
```

(Import `useShallow` from `zustand/react/shallow` if not already.)

- [ ] **Step 4: Run → PASS.**

- [ ] **Step 5: Commit** — `git commit -am "feat(client): AddProject picks a machine"`

---

## Batch B — Presence avatars in sidebar (Task 3)

### Task 3: PresenceAvatars on session rows

**Files:**
- Create: `packages/client/src/components/PresenceAvatars.tsx`
- Create: `packages/client/src/components/PresenceAvatars.test.tsx`
- Modify: `packages/client/src/components/WorkspaceSidebar.tsx` (use it in `SessionRow`)

The avatars are tiny 14×14 px chips with the first two uppercase letters of each viewer's `name`, capped at three with a `+N` overflow. Mirror the style of `SessionPanel`'s viewers row.

- [ ] **Step 1: Failing test** — `PresenceAvatars.test.tsx`:

```tsx
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { PresenceAvatars } from "./PresenceAvatars.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

function noop(): Controller { return {} as Controller; }

describe("PresenceAvatars", () => {
  it("renders one chip per viewer up to 3, with an overflow indicator", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1",
      viewers: [
        { userId: "u-1", name: "Alice", role: "owner" },
        { userId: "u-2", name: "Bob", role: "collaborator" },
        { userId: "u-3", name: "Charlie", role: "observer" },
        { userId: "u-4", name: "Dana", role: "collaborator" },
      ],
    });
    render(<AppProvider value={{ store, controller: noop() }}><PresenceAvatars sessionId="s-1" /></AppProvider>);
    expect(screen.getByText("AL")).toBeDefined();
    expect(screen.getByText("BO")).toBeDefined();
    expect(screen.getByText("CH")).toBeDefined();
    expect(screen.getByText("+1")).toBeDefined();
  });

  it("renders nothing when no viewers are present", () => {
    const store = createSessionStore();
    const { container } = render(<AppProvider value={{ store, controller: noop() }}><PresenceAvatars sessionId="s-empty" /></AppProvider>);
    expect(container.firstChild).toBeNull();
  });

  it("shows an owner star and observer eye via the title attr", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1",
      viewers: [{ userId: "u-1", name: "Alice", role: "owner" }],
    });
    render(<AppProvider value={{ store, controller: noop() }}><PresenceAvatars sessionId="s-1" /></AppProvider>);
    expect(screen.getByTitle(/Alice.*owner/)).toBeDefined();
  });
});
```

- [ ] **Step 2: Run → FAIL.**

- [ ] **Step 3: Implement** `PresenceAvatars.tsx`:

```tsx
import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";

export function PresenceAvatars({ sessionId }: { sessionId: string }) {
  const viewers = useSessionState(useShallow((s) => s.presence.get(sessionId) ?? []));
  if (viewers.length === 0) return null;
  const visible = viewers.slice(0, 3);
  const overflow = viewers.length - visible.length;
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5">
      {visible.map((viewer) => (
        <span
          key={viewer.userId}
          title={`${viewer.name}${viewer.role ? " — " + viewer.role : ""}`}
          className={cn(
            "inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-muted px-0.5 text-[8px] font-medium text-foreground",
            viewer.role === "owner" && "ring-1 ring-amber-500",
            viewer.role === "observer" && "opacity-60",
          )}
        >
          {viewer.name.slice(0, 2).toUpperCase()}
        </span>
      ))}
      {overflow > 0 ? (
        <span className="text-[8px] text-muted-foreground">+{overflow}</span>
      ) : null}
    </span>
  );
}
```

In `WorkspaceSidebar.tsx` `SessionRow`, add `<PresenceAvatars sessionId={session.sessionId} />` between the vendor label and the name (or wherever fits). The plan suggests right of the vendor label:

```tsx
function SessionRow({ session, active, onOpenSession }) {
  return (
    <li className={...}>
      <span ...>*</span>
      <button ...>{session.name || session.cwd}</button>
      <PresenceAvatars sessionId={session.sessionId} />
      <span ...>{session.vendor}</span>
    </li>
  );
}
```

- [ ] **Step 4: Run → PASS** (both `PresenceAvatars.test.tsx` and the existing `WorkspaceSidebar.test.tsx` — make sure adding the new element doesn't break existing assertions; if it does, adjust selectors to be element-specific).

- [ ] **Step 5: Commit** — `git commit -am "feat(client): presence avatars on sidebar session rows"`

---

## Batch C — Share entry-point (Task 4)

### Task 4: ShareDialog (project header button)

**Files:**
- Create: `packages/client/src/components/ShareDialog.tsx`
- Create: `packages/client/src/components/ShareDialog.test.tsx`
- Modify: `packages/client/src/components/WorkspaceSidebar.tsx` — add a small "Share" button on project headers when `relayUser` is set and the project's machine is in the machines map.

The dialog posts to the relay's `/machines/<id>/shares` endpoint with `{ userId, role }`. It uses `relayAuthenticate` from `@cadre/transport`. The button is only visible when:
- `relayUser` is present (the client is in relay mode), AND
- `project.machineId !== "local"` (sharing a local project doesn't make sense), AND
- `machines.has(project.machineId)` (the relay knows the machine).

If `relayAuthenticate` fails or the POST returns non-2xx, the error renders inline in the dialog. The plan does NOT add a daemon command; this is direct REST to the relay reusing existing 3R infrastructure.

- [ ] **Step 1: Failing test** — `ShareDialog.test.tsx`:

```tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ShareDialog } from "./ShareDialog.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

function noop(): Controller { return {} as Controller; }

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("ShareDialog", () => {
  it("calls relay /shares with the entered userId + selected role", async () => {
    const store = createSessionStore();
    store.getState().setRelayUser({ relayUrl: "http://relay.test", userId: "u-me", publicKey: "pk", secretKey: "sk", displayName: "Me" });
    // Stub the auth + share fetch.
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/challenge")) return new Response(JSON.stringify({ challengeId: "c-1", nonce: "n-1" }), { status: 200 });
      if (url.endsWith("/auth/verify")) return new Response(JSON.stringify({ token: "tok-1" }), { status: 200 });
      if (url.endsWith("/machines/m-1/shares")) return new Response("{}", { status: 200 });
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AppProvider value={{ store, controller: noop() }}><ShareDialog machineId="m-1" onClose={vi.fn()} /></AppProvider>);
    fireEvent.change(screen.getByLabelText(/share with user/i), { target: { value: "u-collaborator" } });
    fireEvent.change(screen.getByLabelText(/share role/i), { target: { value: "observer" } });
    fireEvent.click(screen.getByRole("button", { name: /^Share$/i }));
    await waitFor(() => {
      const sharePost = fetchMock.mock.calls.find((c) => String(c[0]).endsWith("/machines/m-1/shares"));
      expect(sharePost).toBeDefined();
      const body = JSON.parse(String((sharePost![1] as RequestInit).body));
      expect(body).toEqual({ userId: "u-collaborator", role: "observer" });
    });
  });

  it("renders an error when the share POST returns non-2xx", async () => {
    const store = createSessionStore();
    store.getState().setRelayUser({ relayUrl: "http://relay.test", userId: "u-me", publicKey: "pk", secretKey: "sk", displayName: "Me" });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/challenge")) return new Response(JSON.stringify({ challengeId: "c-1", nonce: "n-1" }), { status: 200 });
      if (url.endsWith("/auth/verify")) return new Response(JSON.stringify({ token: "tok-1" }), { status: 200 });
      if (url.endsWith("/machines/m-1/shares")) return new Response("forbidden", { status: 403 });
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AppProvider value={{ store, controller: noop() }}><ShareDialog machineId="m-1" onClose={vi.fn()} /></AppProvider>);
    fireEvent.change(screen.getByLabelText(/share with user/i), { target: { value: "u-x" } });
    fireEvent.click(screen.getByRole("button", { name: /^Share$/i }));
    await waitFor(() => {
      expect(screen.getByText(/share failed/i)).toBeDefined();
    });
  });
});
```

NOTE: We use the global `fetch` here, but a cleaner approach is to accept `fetchImpl?: typeof fetch` as a prop, like `RelayControls.tsx` does. **Use the `fetchImpl` prop approach** to match the repo's existing pattern; the tests then pass the mock as a prop instead of stubbing the global.

Adjust the test to use the prop:

```tsx
render(<AppProvider value={{ store, controller: noop() }}><ShareDialog machineId="m-1" onClose={vi.fn()} fetchImpl={fetchMock} /></AppProvider>);
```

- [ ] **Step 2: Run → FAIL.**

- [ ] **Step 3: Implement** `ShareDialog.tsx`:

```tsx
import { useState } from "react";
import { useSessionState } from "../react/context.js";
import { relayAuthenticate } from "@cadre/transport/client";
import type { ShareRole } from "@cadre/protocol";

export function ShareDialog({
  machineId,
  onClose,
  fetchImpl,
}: {
  machineId: string;
  onClose: () => void;
  fetchImpl?: typeof fetch;
}) {
  const relayUser = useSessionState((s) => s.relayUser);
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<ShareRole>("collaborator");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!relayUser || !userId.trim()) return;
    setError(undefined);
    setBusy(true);
    const doFetch = fetchImpl ?? fetch;
    try {
      const token = await relayAuthenticate(relayUser.relayUrl, relayUser.publicKey, relayUser.secretKey, doFetch);
      const res = await doFetch(`${relayUser.relayUrl}/machines/${machineId}/shares`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ userId: userId.trim(), role }),
      });
      if (!res.ok) throw new Error(`share failed: ${res.status}`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded border border-border bg-background p-3 text-sm shadow-lg">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-xs font-medium">Share machine {machineId}</span>
        <button aria-label="close share" className="ml-auto text-xs text-muted-foreground" onClick={onClose}>x</button>
      </div>
      <label className="mb-1 block text-xs" htmlFor={`share-user-${machineId}`}>Share with user</label>
      <input
        id={`share-user-${machineId}`}
        aria-label="share with user"
        className="mb-2 w-full rounded border border-border bg-background px-1 text-xs"
        placeholder="userId"
        value={userId}
        onChange={(e) => setUserId(e.target.value)}
      />
      <label className="mb-1 block text-xs" htmlFor={`share-role-${machineId}`}>Role</label>
      <select
        id={`share-role-${machineId}`}
        aria-label="share role"
        className="mb-2 w-full rounded border border-border bg-background px-1 text-xs"
        value={role}
        onChange={(e) => setRole(e.target.value as ShareRole)}
      >
        <option value="collaborator">collaborator</option>
        <option value="observer">observer</option>
      </select>
      <button
        type="button"
        className="w-full rounded bg-primary px-2 py-1 text-xs text-primary-foreground disabled:opacity-50"
        disabled={busy || !userId.trim() || !relayUser}
        onClick={() => void submit()}
      >
        Share
      </button>
      {error ? <p className="mt-1 text-[10px] text-destructive">{error}</p> : null}
    </div>
  );
}
```

In `WorkspaceSidebar.tsx` `ProjectBlock`, add a small Share button next to the spawn `+`:

```tsx
const relayUser = useSessionState((s) => s.relayUser);
const machineKnown = useSessionState((s) => s.machines.has(project.machineId));
const canShare = !!relayUser && project.machineId !== "local" && machineKnown;
const [shareOpen, setShareOpen] = useState(false);
// ...
{canShare ? (
  <button
    aria-label={`share ${project.name}`}
    className="rounded border border-border px-1 text-[10px] hover:bg-accent"
    onClick={() => setShareOpen(true)}
  >
    Share
  </button>
) : null}
// ...
{shareOpen ? <ShareDialog machineId={project.machineId} onClose={() => setShareOpen(false)} /> : null}
```

Add a `WorkspaceSidebar.test.tsx` case:

```tsx
it("shows a Share button on a project hosted on a known relay machine", () => {
  const store = createSessionStore();
  const remote = { ...gitProject, machineId: "m-1" };
  store.getState().applyEvent({ type: "project.list.result", projects: [remote] });
  store.getState().setMachines([{ machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-24T10:00:00Z" }]);
  store.getState().setRelayUser({ relayUrl: "http://relay.test", userId: "u-me", publicKey: "pk", secretKey: "sk", displayName: "Me" });
  render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
  expect(screen.getByLabelText(/share cadre/i)).toBeDefined();
});

it("hides the Share button on a local project", () => {
  const store = createSessionStore(); seed(store);
  store.getState().setRelayUser({ relayUrl: "http://relay.test", userId: "u-me", publicKey: "pk", secretKey: "sk", displayName: "Me" });
  // seed() uses machineId: "m-1" — change a project to be "local"
  const localProject = { ...gitProject, machineId: "local", projectId: "p-local" };
  store.getState().applyEvent({ type: "project.lifecycle", change: "added", project: localProject });
  render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
  expect(screen.queryByLabelText(/share .*local/i)).toBeNull();
});
```

- [ ] **Step 4: Run → PASS.**

- [ ] **Step 5: Commit** — `git commit -am "feat(client): Share entry-point dialog on project rows"`

---

## Batch D — Final gates (Task 5)

### Task 5: Repo-wide build + typecheck + test

- [ ] **Step 1:** `pnpm -r build` — green.
- [ ] **Step 2:** `pnpm -r typecheck` — green.
- [ ] **Step 3:** `pnpm -r test` — green.
- [ ] **Step 4:** Spot-checks:
  - `rg "vcs\\.kind === \"(git|perforce)\"" packages/client/src` — empty.
  - `rg "TODO|FIXME" packages/client/src` — same as before (no new ones).
- [ ] **Step 5:** If anything's red, fix in this task and commit with `fix(client): plan 6 cleanup`. If everything's already green, no commit needed.

---

## Self-review checklist

- **Spec / goal coverage:**
  - Machine badges on projects (Task 1).
  - Add-project-on-machine (Task 2).
  - Offline machine dim + (existing) reconnect/login affordance (Task 1 + Plan 4 already wired `health !== "ok"` → "Sign in / Reconnect").
  - Share entry points (Task 4).
  - Presence avatars in sidebar (Task 3).

- **Placeholder scan:** Every step has real code. The `relayAuthenticate` import path is real (`@cadre/transport/client`). The dialog `fetchImpl` prop matches `RelayControls.tsx`'s pattern.

- **Type consistency:** `ShareRole` imported from `@cadre/protocol`. `MachineInfo` shape (`name`, `online`, `lastSeenAt`) matches what `RelayControls.tsx` already uses. `useShallow` for array selectors (matches Plan 4 + Plan 5 patterns).

- **What's deferred:**
  - Multi-machine project addition over the relay (the protocol is machine-aware but adding a project on a remote machine requires sending `project.add` through the relay forwarder, which isn't wired for `project.*` commands yet — see the wiring task in Plan 4 prereq, only local sockets get composite-routed). Surfacing here is just UI; deeper plumbing belongs in a separate "remote project management" plan.
  - Workspaces with multiple machines (the workspace switcher already groups by project — it works across machines transparently).
  - Role/attribution badges in the sidebar viewer chip pop-over — `PresenceAvatars` ring-highlights owner already; a richer role-management UI lives in the SessionPanel viewers row (already there per earlier phases).

## Done when

`pnpm -r build && pnpm -r test && pnpm -r typecheck` all green. The sidebar shows a machine name + online/offline dot on each project row, projects on offline machines render dimmed, the Add-project flow lets users pick a machine, a Share button appears on relay-known machines and posts to the relay's `/shares` endpoint with the entered userId + role, and presence avatars render beside session rows. **End of the planned VCS-worktrees-redesign work** — proceed to `superpowers:finishing-a-development-branch`.
