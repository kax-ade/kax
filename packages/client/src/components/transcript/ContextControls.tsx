import { useCallback, useEffect, useRef, useState } from "react";
import { Gauge } from "lucide-react";
import type { ProviderQuotaMsg, ProviderQuotaWindowMsg, SessionContextMsg, SessionContextResultMsg } from "@cadre/protocol";
import { useLocale, useT } from "../../i18n/index.js";
import { useController } from "../../react/context.js";
import { Button } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "../ui/popover.js";

export const QUOTA_STALE_MS = 60_000;
type Request = (action: SessionContextMsg["action"]) => Promise<SessionContextResultMsg>;

export function quotaIsStale(quota: ProviderQuotaMsg, now: number): boolean {
  const measured = Date.parse(quota.measuredAt);
  return !Number.isFinite(measured) || now - measured >= QUOTA_STALE_MS || measured - now > QUOTA_STALE_MS ||
    quota.windows.some((window) => window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now);
}

function QuotaWindow({ window }: { window: ProviderQuotaWindowMsg }) {
  const t = useT();
  const locale = useLocale();
  const name = window.minutes === 300 ? t("session.contextControls.fiveHour") : window.minutes === 10_080 ? t("session.contextControls.weekly") : window.minutes !== undefined ? t("session.contextControls.minutes", { count: window.minutes }) : t("session.contextControls.window");
  const label = window.id === "seven_day_oauth_apps" ? t("session.contextControls.connectedApps") : window.label;
  return <li className="flex flex-col gap-1 rounded border border-border p-2 text-xs">
    <div className="flex justify-between gap-3"><span>{label === undefined ? name : `${label} · ${name}`}</span><span className="tabular-nums">{window.usedPercent === undefined ? t("session.contextControls.unknown") : t("session.contextControls.used", { percent: new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(window.usedPercent) })}</span></div>
    {window.usedPercent !== undefined ? <progress aria-label={name} max={100} value={window.usedPercent} className="h-1.5 w-full accent-primary" /> : null}
    <span className="text-muted-foreground">{window.resetsAt === undefined ? t("session.contextControls.resetUnknown") : t("session.contextControls.resets", { at: new Date(window.resetsAt).toLocaleString(locale) })}</span>
  </li>;
}

/** The popover body is also a scenario surface, so honest unavailable/stale states can be viewed. */
export function ContextControlsContent({ request, writable, busy }: { request: Request; writable: boolean; busy: boolean }) {
  const t = useT();
  const locale = useLocale();
  const [capabilities, setCapabilities] = useState<SessionContextResultMsg>();
  const [quota, setQuota] = useState<ProviderQuotaMsg>();
  const [pending, setPending] = useState<SessionContextMsg["action"]>();
  const [error, setError] = useState<string>();
  const [failedRefresh, setFailedRefresh] = useState(false);
  const [requested, setRequested] = useState(false);
  const [now, setNow] = useState(Date.now);
  const generation = useRef(0);
  const run = useCallback(async (action: SessionContextMsg["action"]) => {
    const current = ++generation.current;
    setPending(action);
    setError(undefined);
    if (action === "compact") setRequested(false);
    try {
      const result = await request(action);
      if (current !== generation.current) return;
      setCapabilities(result);
      if (action === "quota") { setQuota(result.quota); setFailedRefresh(false); setNow(Date.now()); }
      if (action === "compact") setRequested(true);
    } catch (failure) {
      if (current !== generation.current) return;
      setError(failure instanceof Error ? failure.message : String(failure));
      if (action === "quota") setFailedRefresh(true);
    } finally {
      if (current === generation.current) setPending(undefined);
    }
  }, [request]);
  useEffect(() => {
    void run("read");
    return () => { generation.current += 1; };
  }, [run]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 10_000); return () => clearInterval(timer); }, []);
  const stale = quota !== undefined && (failedRefresh || !writable || quotaIsStale(quota, now));
  return <div className="flex flex-col gap-3" data-testid="context-controls">
    <h2 className="text-sm font-medium">{t("session.contextControls.title")}</h2>
    <p className="text-xs text-muted-foreground">{t("session.contextControls.explanation")}</p>
    <Button size="xs" variant="outline" disabled={!writable || busy || pending !== undefined || capabilities?.canCompact !== true} onClick={() => void run("compact")}>{t(pending === "compact" ? "session.contextControls.compacting" : "session.contextControls.compact")}</Button>
    {capabilities !== undefined && !capabilities.canCompact ? <p className="text-xs text-muted-foreground">{t("session.contextControls.compactUnavailable")}</p> : busy ? <p className="text-xs text-muted-foreground">{t("session.contextControls.wait")}</p> : null}
    {requested ? <p role="status" className="text-xs">{t("session.contextControls.requested")}</p> : null}
    <div className="flex items-center justify-between gap-2"><h3 className="text-xs font-medium">{t("session.contextControls.quota")}</h3><Button size="xs" variant="ghost" disabled={!writable || pending !== undefined || capabilities?.canReadQuota !== true} onClick={() => void run("quota")}>{t(pending === "quota" ? "session.contextControls.refreshing" : "session.contextControls.refresh")}</Button></div>
    {stale ? <p role="status" className="text-xs text-warn">{t("session.contextControls.stale")}</p> : null}
    {quota === undefined ? <p className="text-xs text-muted-foreground">{t(capabilities?.canReadQuota === false ? "session.contextControls.quotaUnavailable" : "session.contextControls.notRead")}</p> : !quota.available || quota.windows.length === 0 ? <p className="text-xs text-muted-foreground">{t("session.contextControls.quotaUnavailable")}</p> : <ul className="flex flex-col gap-2">{quota.windows.map((window) => <QuotaWindow key={window.id} window={window} />)}</ul>}
    {quota !== undefined ? <p className="text-xs text-muted-foreground">{t("session.contextControls.measured", { at: new Date(quota.measuredAt).toLocaleString(locale) })}</p> : null}
    {error !== undefined ? <div role="alert" className="text-xs text-destructive">{error}</div> : null}
    {capabilities === undefined && pending === undefined ? <Button size="xs" variant="outline" onClick={() => void run("read")}>{t("session.contextControls.retry")}</Button> : null}
  </div>;
}

export function ContextControls({
  sessionId,
  writable,
  busy,
  openRequest = 0,
}: {
  sessionId: string;
  writable: boolean;
  busy: boolean;
  /** Bumped by `/status` to open the session status & quota popover (#998 §2). */
  openRequest?: number;
}) {
  const t = useT();
  const controller = useController();
  const [open, setOpen] = useState(false);
  const lastRequest = useRef(openRequest);
  useEffect(() => {
    if (openRequest !== lastRequest.current) {
      lastRequest.current = openRequest;
      if (openRequest > 0) setOpen(true);
    }
  }, [openRequest]);
  const request = useCallback((action: SessionContextMsg["action"]) => controller.contextControl(sessionId, action), [controller, sessionId]);
  return <Popover open={open} onOpenChange={setOpen}>
    <Tooltip label={t("session.contextControls.title")}><PopoverAnchor asChild><PopoverTrigger aria-label={t("session.contextControls.title")} className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"><Gauge aria-hidden className="size-3.5" /></PopoverTrigger></PopoverAnchor></Tooltip>
    <PopoverContent side="top" align="end" className="w-80 max-w-[calc(100vw-1rem)]">{open ? <ContextControlsContent request={request} writable={writable} busy={busy} /> : null}</PopoverContent>
  </Popover>;
}
