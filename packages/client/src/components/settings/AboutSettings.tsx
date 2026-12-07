import { useEffect, useState } from "react";
import { Dot } from "lucide-react";
import { useSessionState } from "../../react/context.js";
import { usePlatform } from "../../platform/context.js";
import { t as tStatic, useT } from "../../i18n/index.js";
import { useLocalDaemonControls } from "../../daemon/context.js";
import { APP_BUILD } from "../../platform/buildVersion.js";
import { FeedbackDialog } from "./FeedbackDialog.js";
import { CopyDiagnostics } from "../CopyDiagnostics.js";
import { buildDiagnostics, describeServerRequests, homeFromStateDir } from "../../diagnostics/bundle.js";
import { clientTransportLog } from "../../diagnostics/clientLog.js";
import { officialKnownIssuesUrl, officialLegalUrls } from "../../platform/legalUrls.js";
import { Button } from "../ui/button.js";
import { FOCUS_RING } from "../ui/focus.js";
import { LegalLinks } from "../signin/LegalLinks.js";
import { loadThirdPartyNotices } from "./thirdPartyNotices.js";
import type { ChangelogEntry } from "../../../scripts/changelog.mjs";
import { loadChangelog } from "../../changelog/changelog.js";
import { WhatsNewDialog } from "../../changelog/WhatsNewDialog.js";

type Notices = { status: "hidden" } | { status: "loading" } | { status: "shown"; text: string } | { status: "failed" };

export function AboutSettings({
  officialRelayUrl,
  loadNotices = loadThirdPartyNotices,
  loadChangelog: loadChangelogProp = loadChangelog,
}: {
  loadChangelog?: () => Promise<ChangelogEntry[]>;
  /** The build's official relay by default (under `vite dev`, its own proxied origin); tests pin one. */
  officialRelayUrl?: string;
  loadNotices?: () => Promise<string>;
} = {}) {
  const t = useT();
  const platform = usePlatform();
  const [version, setVersion] = useState("dev");
  const [notices, setNotices] = useState<Notices>({ status: "hidden" });
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);
  const servers = useSessionState((s) => s.servers);
  const daemon = useLocalDaemonControls();

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const v = await platform.getAppVersion();
        if (!cancelled) setVersion(v);
      } catch {
        /* keep "dev" fallback */
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [platform]);

  const toggleNotices = () => {
    if (notices.status === "shown" || notices.status === "loading") {
      setNotices({ status: "hidden" });
      return;
    }
    setNotices({ status: "loading" });
    loadNotices().then(
      (text) => setNotices((current) => (current.status === "loading" ? { status: "shown", text } : current)),
      () => setNotices((current) => (current.status === "loading" ? { status: "failed" } : current)),
    );
  };
  const open = notices.status === "shown" || notices.status === "loading";

  const diagnostics = () => {
    const info = daemon.status?.info;
    const stateDir = info?.stateDir ?? daemon.paths?.stateDir;
    const daemonLog = daemon.logLines ?? daemon.status?.error?.logTail ?? null;
    return buildDiagnostics({
      appVersion: version,
      appBuild: APP_BUILD,
      engine: info
        ? { cadreVersion: info.cadreVersion, protocolVersion: info.protocolVersion, build: info.build }
        : null,
      engineNote: daemon.available
        ? tStatic("misc.diagnostics.engineNotRunning")
        : tStatic("misc.diagnostics.engineUnavailable"),
      platform: typeof navigator === "undefined" ? "unknown" : `${navigator.platform} — ${navigator.userAgent}`,
      relayUrls: servers.map((server) => server.relayUrl),
      transportMode: transportMode?.mode,
      transportLog: clientTransportLog(),
      daemonLog,
      // A failed read lands in `actionError`, not `logLines`; without this the note would
      // say "loading..." for ever and that is what would be copied.
      daemonLogNote: !daemon.available
        ? tStatic("misc.diagnostics.logUnavailable")
        : daemon.actionError
          ? tStatic("misc.diagnostics.logFailed", { reason: daemon.actionError })
          : tStatic("misc.diagnostics.logLoading"),
      lastServerRequestId: describeServerRequests(),
      homeDir: homeFromStateDir(stateDir),
      now: new Date(),
    });
  };

  return (
    <div className="flex flex-col gap-3 text-sm">
      <div>
        <div className="font-display text-lg font-semibold tracking-tight">CADRE</div>
        <div className="text-xs text-muted-foreground">
          {t("settings.about.tagline")}
        </div>
      </div>
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <span>{t("settings.about.version")} <span className="font-mono text-foreground">{version}</span></span>
        <Button type="button" variant="outline" size="sm" onClick={() => setWhatsNewOpen(true)}>
          {t("settings.about.whatsNew")}
        </Button>
      </div>
      {whatsNewOpen ? (
        <WhatsNewDialog open load={loadChangelogProp} onClose={() => setWhatsNewOpen(false)} />
      ) : null}
      <div className="text-xs text-muted-foreground">
        {t("settings.about.connection")} <span className="text-foreground">{connection}</span>
        {transportMode ? <> <Dot className="inline h-4 w-4 align-middle" aria-hidden /> {transportMode.mode}</> : null}
      </div>
      <KnownIssuesLink url={officialKnownIssuesUrl(officialRelayUrl)} />
      <div><Button type="button" variant="outline" size="sm" onClick={() => setFeedbackOpen(true)}>{t("settings.feedback.title")}</Button></div>
      {feedbackOpen ? <FeedbackDialog onDiagnosticsSelected={() => { if (daemon.available) daemon.loadLogs(); }} buildDiagnostics={diagnostics} homeDir={homeFromStateDir(daemon.status?.info?.stateDir ?? daemon.paths?.stateDir)} onClose={() => setFeedbackOpen(false)} /> : null}
      <div>
        <CopyDiagnostics
          variant="outline"
          // The daemon's log is fetched on request, not kept: the preview asks for it when it opens,
          // and re-renders with it when it lands.
          onOpen={() => { if (daemon.available) daemon.loadLogs(); }}
          build={diagnostics}
        />
      </div>
      {/* The non-affiliation disclaimer, DESIGN.md Appendix B (#753). The README carries the same text. */}
      <p className="text-xs text-muted-foreground" data-testid="about-trademark">
        {t("settings.about.trademark")}
      </p>
      <LegalLinks urls={officialLegalUrls(officialRelayUrl)} variant="hosted" />
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span>{t("settings.about.license")}</span>
          <Button type="button" variant="outline" size="sm" aria-expanded={open} onClick={toggleNotices}>
            {open ? t("settings.about.hideNotices") : t("settings.about.showNotices")}
          </Button>
        </div>
        {notices.status === "loading" ? (
          <p className="text-xs text-muted-foreground">{t("settings.about.noticesLoading")}</p>
        ) : null}
        {notices.status === "failed" ? (
          <p className="text-xs text-destructive" role="alert">{t("settings.about.noticesFailed")}</p>
        ) : null}
        {notices.status === "shown" ? (
          <pre
            className={`max-h-72 overflow-auto whitespace-pre rounded-md border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed ${FOCUS_RING}`}
            aria-label={t("settings.about.noticesAria")}
            tabIndex={0}
          >
            {notices.text}
          </pre>
        ) : null}
      </div>
    </div>
  );
}

/**
 * What the alpha already knows is broken (#756), beside the version a tester would quote in a
 * report, so they can check before writing one. Opens the browser; when that hop fails, which in a
 * packaged window is otherwise silent (#47), the URL is printed so the page can still be reached.
 */
function KnownIssuesLink({ url }: { url: string | null }) {
  const t = useT();
  const platform = usePlatform();
  const [failed, setFailed] = useState(false);
  if (url === null) return null;
  return (
    <div className="grid gap-1 text-xs text-muted-foreground">
      <p>
        <a
          href={url}
          rel="noreferrer noopener"
          draggable={false}
          className={`rounded-sm underline underline-offset-2 hover:text-foreground ${FOCUS_RING}`}
          onClick={(event) => {
            event.preventDefault();
            setFailed(false);
            void Promise.resolve(platform.openExternal(url)).catch(() => setFailed(true));
          }}
          onAuxClick={(event) => {
            event.preventDefault();
            setFailed(false);
            void Promise.resolve(platform.openExternal(url)).catch(() => setFailed(true));
          }}
        >
          {t("settings.about.knownIssues")}
        </a>
      </p>
      {failed ? (
        <p role="alert" className="text-destructive">
          {t("signin.legal.openFailed", { url })}
        </p>
      ) : null}
    </div>
  );
}
