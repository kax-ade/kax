import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Menu, Monitor, SquarePen, X } from "lucide-react";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { usePlatform } from "../platform/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { SessionPanel } from "../components/SessionPanel.js";
import { DraftPanel } from "../components/draft/DraftPanel.js";
import { ForkDraftPanel } from "../components/branch/ForkDraftPanel.js";
import { RelayAuthRequired } from "../components/RelayAuthRequired.js";
import { SignInDialog } from "../components/SignInDialog.js";
import { ApproveSignInDialog } from "../components/signin/ApproveSignInDialog.js";
import { useSignOut } from "../components/useSignOut.js";
import { WorkbenchProblems } from "../workbench/WorkbenchProblems.js";
import { setDraftSurface } from "../workbench/openDraft.js";
import { useOpenNewChat } from "../components/newChat.js";
import { useSidebarTree } from "../components/use-sidebar-tree.js";
import { sessionTitle, type HostGroup } from "../components/session-list.js";
import { useRememberedSession } from "../hooks/useRememberedSession.js";
import { FORK_DRAFT_PREFIX } from "../store/forkDrafts.js";
import {
  selectActiveRelayUrl, selectActiveWorkspace, selectRailServer, selectRequiresRelayAuth,
  type JoinedServer,
} from "../store/context.js";
import type { SessionSummary } from "@cadre/protocol";
import { SessionProviderIcon } from "../components/ProviderIcon.js";
import { InstallHint } from "./InstallHint.js";
import { Tooltip } from "../components/ui/tooltip.js";
import { FOCUS_RING_FIELD } from "../components/ui/focus.js";

/**
 * **The phone shell**, modelled on ChatGPT's mobile app: the conversation fills the screen, and
 * everything else -- which workspace, which machine, which chat -- lives in a drawer that slides in
 * from the left and gets out of the way the moment a choice is made.
 *
 * It renders the same `SessionPanel` and `DraftPanel` the desktop's editor tabs hold, against the
 * same store, so a chat behaves identically on both; what differs is only the chrome around it.
 * There are no tabs: one conversation is on screen at a time, which is what `activeSessionId` and
 * `activeDraftMachineId` already say.
 */
export function MobileShell() {
  const t = useT();
  const store = useStoreApi();
  const platform = usePlatform();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const openerRef = useRef<HTMLButtonElement>(null);
  /*
    Closing hands focus back to the menu button, which is where it was before the drawer opened.
    Without this, focus stays on a node inside the drawer that has just become inert, and the next
    Tab starts from the top of the document.
  */
  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    // After the commit that lifts `inert` off the header, or the focus call is refused.
    requestAnimationFrame(() => openerRef.current?.focus());
  }, []);
  useRememberedSession();

  // A draft opens here rather than in a workbench editor; see `DraftSurface`.
  useEffect(() => setDraftSurface({
    open: (machineId) => {
      store.getState().setActiveDraft(machineId);
      setDrawerOpen(false);
    },
    close: (machineId) => {
      if (store.getState().activeDraftMachineId === machineId) store.getState().setActiveDraft(undefined);
    },
  }), [store]);
  // The conversation is always "the focused editor" here, which is what derives the active project.
  useEffect(() => { store.getState().setSessionEditorActive(true); }, [store]);

  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const activeDraft = useSessionState((s) => s.activeDraftMachineId);
  const session = useSessionState((s) => (activeSessionId ? s.sessions.get(activeSessionId) : undefined));
  const transcripts = useSessionState((s) => s.transcripts);
  const requiresAuth = useSessionState((s) => selectRequiresRelayAuth(s, { hasLocalDaemon: platform.hasLocalDaemon }));
  const relayUrl = useSessionState(selectActiveRelayUrl);
  const { machine } = useSidebarTree(Date.now());
  const openNewChat = useOpenNewChat();

  const title = activeDraft !== undefined
    ? t("mobile.shell.untitled")
    : session ? sessionTitle(session, transcripts) : "Cadre";
  const canStart = machine !== undefined && machine.known;

  // Escape closes the drawer, for a keyboard on a tablet.
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") closeDrawer(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen, closeDrawer]);

  let body;
  if (requiresAuth) body = <RelayAuthRequired relayUrl={relayUrl} />;
  else if (activeDraft?.startsWith(FORK_DRAFT_PREFIX)) body = <ForkDraftPanel id={activeDraft} />;
  else if (activeDraft !== undefined) body = <DraftPanel machineId={activeDraft} />;
  else if (activeSessionId !== undefined && session) body = <SessionPanel key={activeSessionId} sessionId={activeSessionId} />;
  else body = (
    <div data-testid="mobile-empty" className="flex h-full flex-col items-center justify-center gap-2 px-8 text-center">
      <h1 className="font-display text-xl font-semibold">{t("mobile.shell.emptyTitle")}</h1>
      <p className="text-sm text-muted-foreground">{t("mobile.shell.emptyBody")}</p>
    </div>
  );

  return (
    <div data-mobile-shell className="mobile-shell flex flex-col bg-background text-foreground">
      {/*
        `inert` while the drawer is open: the drawer is modal, so the conversation and the header
        behind the scrim must leave the tab order and the accessibility tree with it.
      */}
      <header
        inert={drawerOpen || undefined}
        className="mobile-header mobile-safe-top flex shrink-0 items-center gap-1 border-b border-border px-1"
      >
        <Tooltip label={t("mobile.shell.openDrawer")}><button
          type="button"
          ref={openerRef}
          aria-label={t("mobile.shell.openDrawer")}
          aria-expanded={drawerOpen}
          aria-controls="mobile-drawer"
          className="mobile-tap flex items-center justify-center rounded-md hover:bg-accent"
          onClick={() => setDrawerOpen(true)}
        >
          <Menu className="h-5 w-5" aria-hidden />
        </button></Tooltip>
        <div data-testid="mobile-title" className="min-w-0 flex-1 truncate text-center text-sm font-medium">{title}</div>
        <Tooltip label={canStart ? (machine ? t("mobile.shell.newChatOn", { machine: machine.name }) : t("mobile.shell.newChat")) : t("mobile.shell.newChatUnavailable")}><button
          type="button"
          aria-label={machine ? t("mobile.shell.newChatOn", { machine: machine.name }) : t("mobile.shell.newChat")}
          aria-disabled={!canStart || undefined}
          className={cn("mobile-tap flex items-center justify-center rounded-md", canStart ? "hover:bg-accent" : "opacity-40")}
          onClick={() => { if (canStart) openNewChat(machine.machineId); }}
        >
          <SquarePen className="h-5 w-5" aria-hidden />
        </button></Tooltip>
      </header>
      <main inert={drawerOpen || undefined} className="relative flex min-h-0 flex-1 flex-col overflow-hidden">{body}</main>
      <div inert={drawerOpen || undefined} className="contents"><InstallHint /></div>
      <MobileDrawer open={drawerOpen} onClose={closeDrawer} />
      <WorkbenchProblems />
    </div>
  );
}

function MobileDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const controller = useController();
  const openNewChat = useOpenNewChat();
  const [now, setNow] = useState(() => Date.now());
  // The relative times and the horizon move with the clock; a minute is fine-grained enough.
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [open]);
  const tree = useSidebarTree(now);
  const setActiveMachineId = useSessionState((s) => s.setActiveMachineId);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const activeDraft = useSessionState((s) => s.activeDraftMachineId);
  const transcripts = useSessionState((s) => s.transcripts);
  const connection = useSessionState((s) => s.connection);
  const [query, setQuery] = useState("");
  /*
    Opening moves focus into the drawer, onto its close button: the drawer is modal and everything
    behind it is inert, so focus left on the menu button would be on a node nothing can reach.
  */
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    // After the commit that lifts `inert` off the drawer, or the focus call is refused.
    const frame = requestAnimationFrame(() => closeRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const sessions = useMemo(() => {
    const seen = new Set<string>();
    const all: SessionSummary[] = [];
    for (const session of [...tree.pinnedSessions, ...tree.groups.flatMap((group) => group.sessions)]) {
      if (seen.has(session.sessionId)) continue;
      seen.add(session.sessionId);
      all.push(session);
    }
    const needle = query.trim().toLowerCase();
    return needle === "" ? all : all.filter((s) => sessionTitle(s, transcripts).toLowerCase().includes(needle));
  }, [tree.pinnedSessions, tree.groups, transcripts, query]);

  const selectSession = useCallback((sessionId: string) => {
    controller.openSession(sessionId);
    onClose();
  }, [controller, onClose]);

  const machines = [...tree.machines.online, ...tree.machines.offline];
  const canStart = tree.machine !== undefined && tree.machine.known;

  return (
    <>
      <div
        aria-hidden
        data-testid="mobile-scrim"
        className={cn("mobile-scrim fixed inset-0 z-30 bg-black/40", open ? "opacity-100" : "pointer-events-none opacity-0")}
        onClick={onClose}
      />
      <aside
        id="mobile-drawer"
        aria-label={t("mobile.shell.drawerAria")}
        aria-hidden={!open}
        inert={!open || undefined}
        data-open={open}
        className={cn(
          "mobile-drawer mobile-safe-top mobile-safe-bottom fixed inset-y-0 left-0 z-40 flex w-[85vw] max-w-80 flex-col bg-card shadow-xl",
          open ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <div className="flex items-center gap-1 px-2 pt-2">
          <WorkspacePicker onPicked={onClose} />
          <button
            type="button"
            ref={closeRef}
            aria-label={t("mobile.shell.closeDrawer")}
            className="mobile-tap flex shrink-0 items-center justify-center rounded-md hover:bg-accent"
            onClick={onClose}
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>
        <div className="px-2 pt-2">
          <MachinePicker
            machines={machines}
            active={tree.machine}
            connected={connection === "connected"}
            onSelect={setActiveMachineId}
          />
        </div>
        <div className="px-2 pt-2">
          <button
            type="button"
            aria-disabled={!canStart || undefined}
            className={cn("mobile-row flex w-full items-center gap-3 rounded-md px-3 text-left text-sm", canStart ? "hover:bg-accent" : "opacity-50")}
            onClick={() => { if (canStart) openNewChat(tree.machine!.machineId); }}
          >
            <SquarePen className="h-4 w-4 shrink-0" aria-hidden />
            {t("mobile.shell.newChat")}
          </button>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("mobile.drawer.searchPlaceholder")}
            aria-label={t("mobile.drawer.searchPlaceholder")}
            className={`mt-2 h-10 w-full rounded-md border border-border bg-background px-3 text-base transition-colors hover:bg-row-hover/50 ${FOCUS_RING_FIELD}`}
          />
        </div>
        <div className="px-4 pb-1 pt-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">{t("mobile.drawer.chats")}</div>
        <nav aria-label={t("mobile.drawer.chats")} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2">
          {sessions.length === 0 ? (
            <p className="px-3 py-2 text-sm text-muted-foreground">{t("mobile.drawer.noChats")}</p>
          ) : (
            <ul className="grid gap-0.5">
              {tree.machine && activeDraft === tree.machine.machineId ? (
                <li>
                  <div aria-current="page" className="mobile-row flex items-center rounded-md bg-accent px-3 text-sm">
                    {t("mobile.shell.untitled")}
                  </div>
                </li>
              ) : null}
              {sessions.map((session) => {
                const current = activeDraft === undefined && session.sessionId === activeSessionId;
                return (
                  <li key={session.sessionId}>
                    <button
                      type="button"
                      aria-current={current ? "page" : undefined}
                      className={cn("mobile-row flex w-full min-w-0 items-center gap-2 rounded-md px-3 text-left text-sm", current ? "bg-accent text-accent-foreground" : "hover:bg-accent")}
                      onClick={() => selectSession(session.sessionId)}
                    >
                      {/* The desktop row's own mark, so "this chat is working" reads the same on both. */}
                      <SessionProviderIcon sessionId={session.sessionId} vendor={session.vendor} className="h-4 w-4 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{sessionTitle(session, transcripts)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>
      </aside>
    </>
  );
}

/**
 * Which machine the chat list (and a new chat) is on. A native `<select>` rather than the desktop's
 * dropdown menu: on a phone the OS picker is the control people already know, and it is reachable
 * with one thumb however long the roster gets.
 */
function MachinePicker({ machines, active, connected, onSelect }: {
  machines: HostGroup[];
  active?: HostGroup;
  connected: boolean;
  onSelect: (machineId: string) => void;
}) {
  const t = useT();
  if (machines.length === 0) {
    return (
      <div className="mobile-row flex items-center gap-3 rounded-md px-3 text-sm text-muted-foreground">
        <Monitor className="h-4 w-4 shrink-0" aria-hidden />
        {connected ? t("mobile.drawer.noMachines") : t("mobile.drawer.notConnected")}
      </div>
    );
  }
  return (
    <label className="mobile-row relative flex items-center gap-3 rounded-md bg-background px-3 text-sm">
      <Monitor className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="sr-only">{t("mobile.drawer.machine")}</span>
      <select
        data-testid="mobile-machine"
        value={active?.machineId ?? ""}
        onChange={(event) => onSelect(event.target.value)}
        className="min-w-0 flex-1 appearance-none truncate bg-transparent text-base font-medium outline-none"
      >
        {machines.map((host) => (
          <option key={host.machineId} value={host.machineId}>
            {host.online ? host.name : `${host.name} (${t("mobile.drawer.offline")})`}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
    </label>
  );
}

/**
 * The workspace in scope, and the way onto every other one this client has joined -- the desktop's
 * rail and server corner, folded into one list because a phone has no column to spare for them.
 */
function WorkspacePicker({ onPicked }: { onPicked: () => void }) {
  const t = useT();
  const controller = useController();
  const platform = usePlatform();
  const servers = useSessionState((s) => s.servers);
  const contexts = useSessionState((s) => s.contexts);
  const active = useSessionState((s) => s.active);
  const pinned = useSessionState((s) => s.pinnedWorkspaces);
  const lastServerId = useSessionState((s) => s.lastServerId);
  const addServer = useSessionState((s) => s.addServer);
  const ensureContextForServer = useSessionState((s) => s.ensureContextForServer);
  const workspace = useSessionState((s) => selectActiveWorkspace(s));
  const shown = selectRailServer({ servers, active, contexts, lastServerId });
  const signOut = useSignOut();
  const [open, setOpen] = useState(false);
  const [joining, setJoining] = useState(false);
  const [approving, setApproving] = useState(false);

  const options: { key: string; label: string; detail: string; current: boolean; go: () => void }[] = [];
  if (platform.hasLocalDaemon) {
    options.push({
      key: "local", label: t("mobile.drawer.local"), detail: "", current: active.contextId === "local",
      go: () => void controller.switchContext({ contextId: "local" }),
    });
  }
  for (const server of servers) {
    const org = contexts.get(server.serverId)?.org;
    const list = org
      ? org.workspaces.map((w) => ({ workspaceId: w.workspaceId, name: w.name }))
      : pinned.filter((p) => p.serverId === server.serverId).map((p) => ({ workspaceId: p.workspaceId, name: p.name ?? p.workspaceId }));
    const host = hostOf(server.relayUrl);
    if (list.length === 0) {
      options.push({
        key: server.serverId, label: host, detail: server.displayName,
        current: active.contextId === server.serverId,
        go: () => void controller.switchContext({ contextId: server.serverId }),
      });
    }
    for (const w of list) {
      options.push({
        key: `${server.serverId}|${w.workspaceId}`, label: w.name, detail: `${host} · ${server.displayName}`,
        current: active.contextId === server.serverId && (active.workspaceId ?? org?.workspaces[0]?.workspaceId) === w.workspaceId,
        go: () => void controller.switchContext({ contextId: server.serverId, workspaceId: w.workspaceId }),
      });
    }
  }

  function joined(server: JoinedServer): void {
    addServer(server);
    ensureContextForServer(server);
    setJoining(false);
    void controller.switchContext({ contextId: server.serverId });
  }

  return (
    <div className="min-w-0 flex-1">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${t("mobile.drawer.workspace")}: ${workspace.name}`}
        data-testid="mobile-workspace"
        className="mobile-row flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left hover:bg-accent"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary text-xs font-semibold text-primary-foreground">
          {workspace.name.slice(0, 1).toUpperCase()}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{workspace.name}</span>
          {shown && !workspace.local ? <span className="block truncate text-xs text-muted-foreground">{hostOf(shown.relayUrl)}</span> : null}
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} aria-hidden />
      </button>
      {open ? (
        <ul className="mt-1 grid gap-0.5 rounded-md border border-border bg-background p-1">
          {options.map((option) => (
            <li key={option.key}>
              <button
                type="button"
                aria-current={option.current ? "true" : undefined}
                className="mobile-row flex w-full min-w-0 items-center gap-2 rounded-sm px-2 text-left hover:bg-accent"
                onClick={() => {
                  setOpen(false);
                  if (!option.current) {
                    option.go();
                    onPicked();
                  }
                }}
              >
                <Check className={cn("h-4 w-4 shrink-0", !option.current && "opacity-0")} aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{option.label}</span>
                  {option.detail ? <span className="block truncate text-xs text-muted-foreground">{option.detail}</span> : null}
                </span>
              </button>
            </li>
          ))}
          <li>
            <button
              type="button"
              className="mobile-row flex w-full items-center gap-2 rounded-sm px-2 text-left text-sm hover:bg-accent"
              onClick={() => { setOpen(false); setJoining(true); }}
            >
              <span className="h-4 w-4 shrink-0" aria-hidden />
              {t("mobile.drawer.signIn")}
            </button>
          </li>
          {shown ? (
            <li>
              <button
                type="button"
                className="mobile-row flex w-full items-center gap-2 rounded-sm px-2 text-left text-sm hover:bg-accent"
                onClick={() => { setOpen(false); setApproving(true); }}
              >
                <span className="h-4 w-4 shrink-0" aria-hidden />
                {t("mobile.drawer.approveSignIn")}
              </button>
            </li>
          ) : null}
          {/*
            The server the header names, as on the desktop's corner. A phone is the device most
            likely to be lent, lost or handed over, so leaving an account has to be possible here,
            and it has to be the same sign-out: refresh token revoked, keys kept for the archives.
          */}
          {shown ? (
            <li>
              <button
                type="button"
                className="mobile-row flex w-full items-center gap-2 rounded-sm px-2 text-left text-sm text-destructive hover:bg-accent"
                onClick={() => {
                  setOpen(false);
                  void signOut(shown.serverId);
                  onPicked();
                }}
              >
                <span className="h-4 w-4 shrink-0" aria-hidden />
                {t("mobile.drawer.signOut", { host: hostOf(shown.relayUrl) })}
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
      {joining ? (
        <SignInDialog
          onClose={() => setJoining(false)}
          onSignedIn={joined}
          onPersist={(server) => { addServer(server); ensureContextForServer(server); }}
        />
      ) : null}
      {approving && shown ? (
        <ApproveSignInDialog
          server={shown}
          accessToken={contexts.get(shown.serverId)?.identity?.accessToken}
          onClose={() => setApproving(false)}
        />
      ) : null}
    </div>
  );
}

function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}
