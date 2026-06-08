import { useMemo, useState } from "react";
import { ConnectionBar } from "./components/ConnectionBar.js";
import { SessionSidebar } from "./components/SessionSidebar.js";
import { TranscriptView } from "./components/TranscriptView.js";
import { PermissionPrompt } from "./components/PermissionPrompt.js";
import { MessageInput } from "./components/MessageInput.js";
import { FileTree } from "./components/FileTree.js";
import { FileTabs, type OpenFile } from "./components/FileTabs.js";
import { EditorPanel } from "./components/EditorPanel.js";
import { useController, useSessionState } from "./react/context.js";
import { createLocalFileSystem } from "./fs/local.js";

export function App() {
  const controller = useController();
  const active = useSessionState((s) => s.activeSessionId);
  const session = useSessionState((s) => (s.activeSessionId ? s.sessions.get(s.activeSessionId) : undefined));
  const events = useSessionState((s) => (s.activeSessionId ? s.transcripts.get(s.activeSessionId) : undefined)) ?? [];
  const status = session?.status;
  const readOnly = session?.class === "human-started";
  const mode = useSessionState((s) => s.themeMode) === "light" ? "light" : "dark";

  const pending = events.find((e) => e.event.kind === "permission_request");
  const pendingData = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };

  // v1: the GUI connects to a single local daemon over ws://127.0.0.1, so every
  // session it can see runs on this machine — always use the local filesystem.
  // (machineId encodes the session's *origin* — "gui"/"cli"/"local" — not its host,
  // so it can't gate local-vs-remote here. Remote sessions / FS-over-protocol arrive
  // with multi-machine in Phase 5, via the createFileSystem factory in fs/index.ts.)
  const fs = useMemo(() => (session ? createLocalFileSystem(session.cwd) : null), [session]);

  const [open, setOpen] = useState<OpenFile[]>([]);
  const [activePath, setActivePath] = useState<string | undefined>(undefined);

  function openFile(path: string) {
    setOpen((o) => (o.some((f) => f.path === path) ? o : [...o, { path, dirty: false }]));
    setActivePath(path);
  }
  function closeFile(path: string) {
    setOpen((o) => o.filter((f) => f.path !== path));
    setActivePath((cur) => (cur === path ? undefined : cur));
  }
  function setDirty(path: string, dirty: boolean) {
    setOpen((o) => o.map((f) => (f.path === path ? { ...f, dirty } : f)));
  }

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <ConnectionBar />
      <div className="flex min-h-0 flex-1">
        <SessionSidebar />
        {session && fs ? (
          <div className="w-60 shrink-0 overflow-y-auto border-r border-border bg-card">
            <div className="px-2 py-1 text-[10px] uppercase tracking-wider text-muted-foreground">{session.cwd}</div>
            <FileTree fs={fs} root={session.cwd} onOpenFile={openFile} />
          </div>
        ) : null}
        <main className="flex min-w-0 flex-1 flex-col">
          <TranscriptView events={events} />
          {active && pending?.event.kind === "permission_request" ? (
            status !== "running" ? (
              <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
                Session ended — decision no longer applicable.
              </div>
            ) : readOnly ? (
              <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
                Read-only mirror — permission decisions are made where this session was started.
              </div>
            ) : (
              <PermissionPrompt
                requestId={String(pendingData.requestId ?? "")}
                tool={String(pendingData.tool ?? "tool")}
                onDecide={(rid, decision) => controller.decide(active, rid, decision)}
              />
            )
          ) : null}
          {active && readOnly && status === "running" ? (
            <div className="m-2 rounded-md border border-border px-3 py-2">
              <button
                type="button"
                className="h-control rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
                onClick={() => controller.takeover(active)}
              >
                Take over (resume as writable session)
              </button>
              <p className="px-1 pt-1 text-xs text-muted-foreground">
                Take over only if the terminal session is idle or closed.
              </p>
            </div>
          ) : (
            <MessageInput
              disabled={!active || status !== "running"}
              readOnly={readOnly && status === "running"}
              onSend={(text) => active && controller.sendInput(active, text)}
            />
          )}
        </main>
        {fs && open.length > 0 ? (
          <div className="flex w-1/2 min-w-0 flex-col border-l border-border">
            <FileTabs open={open} activePath={activePath} onActivate={setActivePath} onClose={closeFile} />
            <div className="min-h-0 flex-1">
              {activePath ? <EditorPanel key={activePath} fs={fs} path={activePath} mode={mode} onDirtyChange={(d) => setDirty(activePath, d)} /> : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
