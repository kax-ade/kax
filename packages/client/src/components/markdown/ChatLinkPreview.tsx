import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CircleDot, GitCommitHorizontal, GitPullRequest, Loader2 } from "lucide-react";
import { GITHUB_PREVIEW, githubPreviewTarget, githubPreviewValue } from "#bundled-plugins/chatPreviews";
import { useT } from "../../i18n/index.js";
import { pluginHostRuntime } from "../../plugins/hostRuntime.js";
import type { PluginIdentity } from "../../plugins/pluginClient.js";
import { useMachinePlugin } from "../../plugins/useMachinePlugin.js";
import { useOptionalSessionState } from "../../react/context.js";
import { useTranscriptSessionId } from "../transcript/transcriptSession.js";
import { Tooltip } from "../ui/tooltip.js";

type Target = NonNullable<ReturnType<typeof githubPreviewTarget>>;
type Preview = NonNullable<ReturnType<typeof githubPreviewValue>>;

export function ChatLinkPreview({ href, children }: { href: string; children: ReactNode }) {
  const target = githubPreviewTarget(href);
  return target ? <GitHubLinkPreview target={target}>{children}</GitHubLinkPreview> : children;
}

function GitHubLinkPreview({ target, children }: { target: Target; children: ReactNode }) {
  const sessionId = useTranscriptSessionId();
  const machineId = useOptionalSessionState((s) => sessionId ? s.sessions.get(sessionId)?.machineId : undefined, undefined);
  const contextId = useOptionalSessionState((s) => s.active.contextId, undefined);
  const plugin = useMachinePlugin(machineId, GITHUB_PREVIEW.pluginId);
  const identity = useMemo<PluginIdentity | undefined>(() => sessionId && machineId ? {
    machineId, sessionId, ...(contextId !== undefined ? { contextId } : {}),
    pluginId: GITHUB_PREVIEW.pluginId, contributionId: GITHUB_PREVIEW.contributionId,
  } : undefined, [contextId, machineId, sessionId]);
  const available = plugin?.manifest.contributions.some((entry) =>
    entry.kind === "service" && entry.id === GITHUB_PREVIEW.contributionId &&
    entry.methods?.some((method) => method.name === GITHUB_PREVIEW.method && method.access === "read"));
  if (!identity || !available || !pluginHostRuntime()) return children;
  return (
    <Tooltip key={`${contextId}:${machineId}:${sessionId}:${target.href}`} label={target.reference}
      side="bottom" maxWidth={360} anchorClassName="inline" className="px-3 py-2 text-xs" interactive
      render={() => <PreviewBody target={target} identity={identity} />}>
      {children}
    </Tooltip>
  );
}

function PreviewBody({ target, identity }: { target: Target; identity: PluginIdentity }) {
  const t = useT();
  const [state, setState] = useState<Preview | "loading" | "unavailable">("loading");
  const { href, reference, kind } = target;
  useEffect(() => {
    const host = pluginHostRuntime();
    if (!host) return;
    let current = true;
    void host.call(identity, GITHUB_PREVIEW.method, { url: href }).then(
      (value) => { if (current) setState(githubPreviewValue(value) ?? "unavailable"); },
      () => { if (current) setState("unavailable"); },
    );
    return () => { current = false; };
  }, [href, identity]);
  const Icon = kind === "commit" ? GitCommitHorizontal : kind === "pull" ? GitPullRequest : CircleDot;
  const status = typeof state !== "string" ? state.state : undefined;
  return (
    <div data-chat-link-preview={kind} className="min-w-0 [overflow-wrap:anywhere]">
      <div className="flex items-center gap-1.5 text-muted-foreground">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span>{reference}</span>
      </div>
      <div aria-live="polite">
        {state === "loading" ? (
          <div className="mt-1 flex items-center gap-1.5">
            <Loader2 aria-hidden className="size-3 motion-safe:animate-spin" />
            {t("session.review.linkPreview.loading")}
          </div>
        ) : state === "unavailable" ? (
          <div className="mt-1 text-muted-foreground">{t("session.review.linkPreview.unavailable")}</div>
        ) : (
          <>
            <div className="mt-1 font-semibold">{state.title}</div>
            {(status || state.author) && (
              <div className="mt-0.5 flex flex-wrap gap-x-2 text-muted-foreground">
                {(status === "open" || status === "closed" || status === "merged" || status === "draft") &&
                  <span>{t(`session.review.linkPreview.${status}`)}</span>}
                {state.author && <span>{state.author}</span>}
              </div>
            )}
            {state.summary && <div className="mt-1 line-clamp-4 whitespace-pre-line">{state.summary}</div>}
          </>
        )}
      </div>
    </div>
  );
}
