import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Bell, CheckCheck } from "lucide-react";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { usePlatform } from "../platform/context.js";
import { useRemoteFeatures } from "./use-remote-features.js";
import { writeAppBadge } from "../notifications/badge.js";
import { notificationInbox, attentionCount, type InboxEntry } from "../notifications/inbox.js";
import { selectRemoteFeatures } from "../store/context.js";
import { closeWorkspacePage } from "./workspacePages/route.js";
import { useT } from "../i18n/index.js";
import { useRailHold } from "./chrome/RailHost.js";
import { FOCUS_RING } from "./ui/focus.js";
import { Tooltip } from "./ui/tooltip.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "./ui/dialog.js";

export function NotificationInbox({ openEditor }: { openEditor?: (sessionId: string) => Promise<unknown> }) {
  const store = useStoreApi();
  const controller = useController();
  const platform = usePlatform();
  const remote = useRemoteFeatures();
  const t = useT();
  const inbox = useMemo(() => notificationInbox(store), [store]);
  const all = useSyncExternalStore(inbox.subscribe, inbox.getSnapshot);
  const servers = useSessionState((state) => state.servers);
  const contexts = useSessionState((state) => state.contexts);
  const sessions = useSessionState((state) => state.sessions);
  const active = useSessionState((state) => state.active.contextId);
  const entries = all.filter((entry) => entry.contextId === "local" ? platform.hasLocalDaemon : remote && servers.some((server) => server.serverId === entry.contextId));
  const count = attentionCount(entries);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const navigation = useRef(0);
  const mounted = useRef(true);
  useRailHold(open);
  useEffect(() => {
    mounted.current = true;
    void inbox.load(platform.config);
    inbox.reconcile();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = store.subscribe(() => {
      timer ??= setTimeout(() => { timer = undefined; inbox.reconcile(); }, 400);
    });
    return () => { mounted.current = false; navigation.current += 1; clearTimeout(timer); off(); };
  }, [inbox, platform.config, store]);
  useEffect(() => {
    // Serialize badge writes: a slow old nonzero update cannot arrive after a clear.
    let disposed = false;
    void writeAppBadge(platform.notifications, count).catch((reason: unknown) => {
      if (!disposed) console.warn("[cadre] could not update app badge", reason);
    });
    return () => { disposed = true; };
  }, [count, platform.notifications]);
  const available = (entry: InboxEntry) => (entry.contextId === active ? sessions : contexts.get(entry.contextId)?.sessions)?.has(entry.sessionId) === true;
  async function activate(entry: InboxEntry) {
    if (!available(entry) || busy) return;
    const mine = ++navigation.current;
    setBusy(true);
    setError(false);
    try {
      if (store.getState().active.contextId !== entry.contextId) await controller.switchContext({ contextId: entry.contextId });
      const state = store.getState();
      if (!mounted.current || mine !== navigation.current || (entry.contextId !== "local" && (!selectRemoteFeatures(state, platform) || !state.servers.some((server) => server.serverId === entry.contextId))) || state.active.contextId !== entry.contextId || !state.sessions.has(entry.sessionId)) return;
      closeWorkspacePage();
      controller.openSession(entry.sessionId);
      if (openEditor) await openEditor(entry.sessionId);
      if (mounted.current && mine === navigation.current) {
        inbox.markRead([entry.id]);
        setOpen(false);
      }
    } catch { if (mounted.current && mine === navigation.current) setError(true); }
    finally { if (mounted.current && mine === navigation.current) setBusy(false); }
  }
  return <Dialog open={open} onOpenChange={(value) => {
    navigation.current += 1;
    setBusy(false);
    setOpen(value);
    setError(false);
    if (value) inbox.markRead(entries.filter((entry) => !entry.waiting).map((entry) => entry.id));
  }}>
    <Tooltip label={t("notifications.inbox")} side="right"><DialogTrigger aria-label={t("notifications.inboxAria", { count })} className={`relative mb-1 flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground ${FOCUS_RING}`}>
      <Bell className="h-4 w-4" aria-hidden />
      {count > 0 ? <span aria-hidden className="absolute right-0 top-0 min-w-4 rounded-full bg-primary px-1 text-2xs leading-4 text-primary-foreground">{count > 99 ? "99+" : count}</span> : null}
    </DialogTrigger></Tooltip>
    <DialogContent className="max-w-xl" data-notification-inbox>
      <DialogHeader><DialogTitle>{t("notifications.inbox")}</DialogTitle><DialogDescription>{t("notifications.inboxDescription")}</DialogDescription></DialogHeader>
      <div className="flex flex-wrap gap-3 text-xs">
        <button type="button" onClick={() => inbox.markRead(entries.map((entry) => entry.id))} className={`flex items-center gap-1 rounded text-muted-foreground hover:text-foreground ${FOCUS_RING}`}><CheckCheck className="h-3.5 w-3.5" aria-hidden />{t("notifications.markRead")}</button>
        <button type="button" onClick={() => inbox.clearRead(entries.map((entry) => entry.id))} className={`rounded text-muted-foreground hover:text-foreground ${FOCUS_RING}`}>{t("notifications.clearRead")}</button>
      </div>
      {error ? <p role="alert" className="text-sm text-destructive">{t("notifications.openFailed")}</p> : null}
      {entries.length === 0 ? <p className="py-8 text-center text-sm text-muted-foreground">{t("notifications.empty")}</p> : <ul className="max-h-[55vh] space-y-2 overflow-y-auto scrollbar-monaco">
        {entries.map((entry) => <li key={entry.id} data-notification-kind={entry.kind}>
          <button type="button" disabled={!available(entry) || busy} onClick={() => void activate(entry)} className={`w-full rounded-lg bg-card p-3 text-left hover:bg-accent disabled:cursor-default disabled:opacity-60 ${FOCUS_RING}`}>
            <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1"><span className="text-sm font-medium">{entry.title}</span>{entry.waiting ? <span className="text-xs text-primary-ink">{t("notifications.waiting")}</span> : !entry.read ? <span className="text-xs text-primary-ink">{t("notifications.unread")}</span> : null}</span>
            <span className="mt-1 block break-words text-xs text-muted-foreground">{entry.body}</span>
            <span className="mt-2 block text-2xs text-muted-foreground">{available(entry) ? new Date(entry.at).toLocaleString() : t("notifications.unavailable")}</span>
          </button>
        </li>)}
      </ul>}
    </DialogContent>
  </Dialog>;
}
