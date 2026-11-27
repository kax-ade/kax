import { PanelRight } from "lucide-react";
import type { CommandDetails } from "../../diff/reviewTarget.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING } from "../ui/focus.js";
import { Tooltip } from "../ui/tooltip.js";
import { openReview } from "../openReview.js";
import type { ToolCallView, ToolRowExtension } from "../transcript/toolRowSlots.js";
import { useTranscriptSessionId } from "../transcript/transcriptSession.js";
import { CommandCode } from "./CommandCode.js";
import { outputLines } from "../transcript/tool-line.js";

/** The command view shown in the per-session Review tab. */
export function CommandPreviewView({ details }: { details: CommandDetails }) {
  const t = useT();
  const lines = outputLines(details.output);
  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground" data-command-preview>
      <div className="flex shrink-0 items-center gap-2 border-b border-divider px-3 py-1.5 text-xs">
        <span className="font-medium">{t("session.tool.shell")}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 font-mono text-xs">
        <section className="space-y-1.5">
          <h2 className="font-sans text-2xs font-medium text-muted-foreground">{t("session.tool.agentInput")}</h2>
          <CommandCode command={details.command} language={details.language} className="text-foreground" />
        </section>
        <section className="mt-3 space-y-1.5 border-t border-divider pt-3">
          <h2 className="font-sans text-2xs font-medium text-muted-foreground">{t("session.tool.cliOutput")}</h2>
          {lines.length === 0 ? (
            <p className="font-sans italic text-muted-foreground">
              {t(details.sharedOutput && !details.combinedOutput ? "session.tool.sharedOutput" : "session.tool.noOutput")}
            </p>
          ) : (
            <pre className="max-w-full overflow-x-auto whitespace-pre scrollbar-monaco" data-command-preview-output tabIndex={0} role="region" aria-label={t("session.tool.cliOutput")}>
              {lines.join("\n")}
            </pre>
          )}
        </section>
        {details.combinedOutput ? (
          <section className="mt-3 space-y-1.5 border-t border-divider pt-3">
            <h2 className="font-sans text-2xs font-medium text-muted-foreground">{t("session.tool.combinedOutput")}</h2>
            <pre className="max-w-full overflow-x-auto whitespace-pre scrollbar-monaco" tabIndex={0} role="region" aria-label={t("session.tool.combinedOutput")}>{outputLines(details.combinedOutput).join("\n")}</pre>
          </section>
        ) : null}
        {details.failed || details.exitCode !== undefined ? (
          <p className={cn("mt-3 border-t border-divider pt-2 font-sans text-2xs", details.failed ? "text-destructive" : "text-muted-foreground")}>
            {details.exitCode === undefined ? t("session.tool.failed") : t("session.tool.exitCode", { code: details.exitCode })}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** Header action for shell rows, parallel to the file edit's Open diff action. */
function OpenCommandPreview({ call }: { call: ToolCallView }) {
  const t = useT();
  const sessionId = useTranscriptSessionId();
  const details = call.commandPreview;
  if (details === undefined || sessionId === undefined) return null;
  return (
    <Tooltip label={t("session.tool.openCommandPreview")} dismissOnPointerLeave>
      <button
        type="button"
        data-tool-open-command-preview=""
        aria-label={t("session.tool.openCommandPreview")}
        onClick={() => void openReview(sessionId, { kind: "command", details })}
        className={cn("flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground", FOCUS_RING)}
      >
        <PanelRight role="presentation" className="h-3.5 w-3.5" />
      </button>
    </Tooltip>
  );
}

export const TOOL_ROW_COMMAND_PREVIEW: ToolRowExtension = {
  id: "command-preview",
  matches: (call) => call.commandPreview !== undefined,
  HeaderActions: OpenCommandPreview,
};
