import { useState } from "react";
import type { Vendor } from "@cadre/protocol";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, RefreshCw } from "lucide-react";
import type { TOptions } from "i18next";
import { useT } from "../../i18n/index.js";
import { usePlatform } from "../../platform/context.js";
import { Button } from "../ui/button.js";
import { SECTION_LABEL } from "../ui/typography.js";
import { openMachineSettings, openPluginStore } from "../workspacePages/route.js";
import { IdleWorktreesDialog } from "../project/IdleWorktreesDialog.js";
import { hasProblems, type CheckFix, type CheckSeverity, type EnvironmentFinding } from "./environmentChecks.js";

const ICONS: Record<CheckSeverity, typeof AlertCircle> = { error: AlertCircle, warning: AlertTriangle, info: Info };
const TONES: Record<CheckSeverity, string> = { error: "text-destructive", warning: "text-warn", info: "text-muted-foreground" };

/**
 * **The environment check on Home (#1380)**: every finding from `environmentChecks.ts`, each with
 * its one safe fix, and a Check again that re-reads the machine.
 *
 * It renders findings and nothing else — which checks exist is the registry's business, so a check
 * added there appears here with no change to this file.
 */
export function EnvironmentCheckPanel({
  findings,
  machine,
  checking,
  pending,
  onRedetect,
  onRetest,
}: {
  findings: readonly EnvironmentFinding[];
  /** The machine whose settings a fix opens. Absent before the roster names it: no settings fix then. */
  machine: { machineId: string; name: string } | undefined;
  /** A re-read or re-test the reader asked for is in flight. */
  checking: boolean;
  /**
   * The machine has not answered everything yet. An empty list then means "nothing found **so
   * far**", and must not be drawn as an all-clear.
   */
  pending: boolean;
  onRedetect(): void;
  onRetest(vendor: Vendor): void;
}) {
  const t = useT();
  const problems = findings.filter((finding) => finding.severity !== "info").length;
  // Held here rather than by the finding's button (#1385): removing the last idle worktree removes the
  // finding, and the cleanup has to stay open to show what it did.
  const [cleanup, setCleanup] = useState(false);
  const onReviewIdle = () => setCleanup(true);
  return (
    <section aria-label={t("workspace.home.checks.title")} data-testid="environment-check" className="flex flex-col gap-2 border-t border-divider pt-3">
      <div className="flex items-center justify-between gap-3">
        <p className={SECTION_LABEL}>{t("workspace.home.checks.title")}</p>
        <Button variant="ghost" size="sm" disabled={checking} onClick={onRedetect} data-testid="environment-check-redetect">
          <RefreshCw aria-hidden className={checking ? "animate-spin" : undefined} />
          {t(checking ? "workspace.home.checks.checking" : "workspace.home.checks.redetect")}
        </Button>
      </div>
      {hasProblems(findings)
        ? <p className="text-xs text-muted-foreground" role="status">{t("workspace.home.checks.summary", { count: problems })}</p>
        : pending
          ? <p className="text-xs text-muted-foreground" role="status">{t("workspace.home.checks.pending")}</p>
          : <p className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
            <CheckCircle2 className="size-3.5 text-ok" aria-hidden />{t("workspace.home.checks.allClear")}
          </p>}
      {findings.length > 0 ? <ul className="flex flex-col gap-2">
        {findings.map((finding) => <FindingRow key={finding.id} finding={finding} machine={machine} checking={checking} onRedetect={onRedetect} onRetest={onRetest} onReviewIdle={onReviewIdle} />)}
      </ul> : null}
      {cleanup && machine !== undefined ? <IdleWorktreesDialog machineId={machine.machineId} onClose={() => setCleanup(false)} /> : null}
    </section>
  );
}

function FindingRow({ finding, machine, checking, onRedetect, onRetest, onReviewIdle }: {
  finding: EnvironmentFinding;
  machine: { machineId: string; name: string } | undefined;
  checking: boolean;
  onRedetect(): void;
  onRetest(vendor: Vendor): void;
  onReviewIdle(): void;
}) {
  const t = useT();
  const Icon = ICONS[finding.severity];
  return (
    <li data-testid={`environment-finding-${finding.id}`} data-severity={finding.severity} className="flex items-start gap-2 text-sm">
      <Icon className={`mt-0.5 size-4 shrink-0 ${TONES[finding.severity]}`} aria-label={t(`workspace.home.checks.severity.${finding.severity}`)} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="break-words">{t(`workspace.home.checks.message.${finding.message}` as const, (finding.params ?? {}) as TOptions)}</p>
        {finding.detail === undefined ? null : <p className="break-words font-mono text-xs text-muted-foreground">{finding.detail}</p>}
        {finding.fix === undefined ? null : <FixButton fix={finding.fix} machine={machine} checking={checking} onRedetect={onRedetect} onRetest={onRetest} onReviewIdle={onReviewIdle} />}
      </div>
    </li>
  );
}

function FixButton({ fix, machine, checking, onRedetect, onRetest, onReviewIdle }: {
  fix: CheckFix;
  machine: { machineId: string; name: string } | undefined;
  checking: boolean;
  onRedetect(): void;
  onRetest(vendor: Vendor): void;
  onReviewIdle(): void;
}) {
  const t = useT();
  const platform = usePlatform();
  const [note, setNote] = useState<string>();
  const button = (label: string, run: () => void, disabled = false) => (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" className="self-start" disabled={disabled} onClick={run}>{label}</Button>
      {note === undefined ? null : <span className="text-xs text-muted-foreground" role="status">{note}</span>}
    </div>
  );
  switch (fix.kind) {
    case "redetect":
      return button(t("workspace.home.checks.fix.redetect"), onRedetect, checking);
    case "retest":
      return button(t("workspace.home.checks.fix.retest"), () => onRetest(fix.vendor), checking);
    case "openProviders":
    case "openNode":
      if (machine === undefined) return null;
      return button(
        t(fix.kind === "openNode" ? "workspace.home.checks.fix.openNode" : "workspace.home.checks.fix.openProviders"),
        () => openMachineSettings({
          machineId: machine.machineId,
          machineName: machine.name,
          section: fix.kind === "openNode" ? "node" : "providers",
          ...(fix.kind === "openProviders" ? { vendor: fix.vendor } : {}),
        }),
      );
    case "openPluginStore":
      return button(t("workspace.home.checks.fix.openPluginStore"), () => openPluginStore(machine?.machineId));
    case "openInstall":
      return button(t("workspace.home.checks.fix.openInstall"), () => {
        void platform.openExternal(fix.url).catch((cause: unknown) => setNote(String(cause instanceof Error ? cause.message : cause)));
      });
    case "reviewIdleWorktrees":
      return machine === undefined ? null : (
        <Button variant="outline" size="sm" className="self-start" data-testid="environment-fix-idle-worktrees" onClick={onReviewIdle}>
          {t("workspace.home.checks.fix.reviewIdleWorktrees")}
        </Button>
      );
    case "copyCommand":
      return button(t("workspace.home.checks.fix.copyCommand", { command: fix.command }), () => {
        const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
        if (!clipboard?.writeText) { setNote(t("workspace.home.checks.copyUnavailable", { command: fix.command })); return; }
        clipboard.writeText(fix.command).then(
          () => setNote(t("workspace.home.copied")),
          () => setNote(t("workspace.home.checks.copyUnavailable", { command: fix.command })),
        );
      });
  }
}

