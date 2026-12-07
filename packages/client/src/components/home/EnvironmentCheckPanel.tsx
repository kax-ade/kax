import { useState } from "react";
import type { ConfigEditMsg, MachineEnvironmentFixResultMsg, Vendor } from "@cadre/protocol";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, RefreshCw } from "lucide-react";
import type { TOptions } from "i18next";
import { useT } from "../../i18n/index.js";
import { usePlatform } from "../../platform/context.js";
import { Button } from "../ui/button.js";
import { SECTION_LABEL } from "../ui/typography.js";
import { openMachineSettings, openPluginStore } from "../workspacePages/route.js";
import { IdleWorktreesDialog } from "../project/IdleWorktreesDialog.js";
import { useController, useSessionState } from "../../react/context.js";
import { modelIdentityOf } from "../modelIdentity.js";
import { ConfigEditDialog } from "./ConfigEditDialog.js";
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
  /*
    A vendor-file edit (#1380): the one under review, and the last one made. Held here for the
    cleanup's reason -- the fix removes its finding, and the Undo has to outlive it.
  */
  const [reviewing, setReviewing] = useState<ConfigEditMsg>();
  const [change, setChange] = useState<MachineEnvironmentFixResultMsg>();
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState<string>();
  /* A model hide (#1380 item 2): what the list was before, so Undo puts exactly that back. */
  const hiddenModels = useSessionState((s) => s.hiddenModels);
  const setHiddenModels = useSessionState((s) => s.setHiddenModels);
  const [hid, setHid] = useState<{ vendor: Vendor; previous: readonly string[]; count: number }>();
  const controller = useController();
  const onEditConfig = (edit: ConfigEditMsg) => setReviewing(edit);
  const onHideModels = (vendor: Vendor, models: readonly string[]) => {
    if (machine === undefined) return;
    const previous = hiddenModels[machine.machineId]?.[vendor] ?? [];
    const identities = models.map((id) => modelIdentityOf(vendor, { id }).identity);
    setHiddenModels(machine.machineId, vendor, [...previous, ...identities.filter((id) => !previous.includes(id))]);
    setHid({ vendor, previous, count: models.length });
  };
  const undoChange = async () => {
    if (machine === undefined || change?.undo === undefined) return;
    setUndoing(true);
    setUndoError(undefined);
    try {
      setChange(await controller.undoMachineEnvironment(machine.machineId, change.undo));
      onRedetect();
    } catch (cause) {
      setUndoError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setUndoing(false);
    }
  };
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
      {change === undefined ? null : <div role="status" data-testid="environment-change" className="flex flex-col gap-1 rounded-md border border-border px-2 py-1.5 text-xs">
        <p className="break-words">{change.restored === undefined
          ? t("workspace.home.checks.edit.changed", { key: change.key, file: change.file })
          : t(change.restored === "file" ? "workspace.home.checks.edit.restoredFile" : "workspace.home.checks.edit.restoredKey", { key: change.key, file: change.file })}</p>
        <p className="break-all font-mono text-2xs text-muted-foreground">{t("workspace.home.checks.edit.backupAt", { backup: change.backup })}</p>
        {change.undo === undefined ? null : <Button variant="outline" size="sm" className="self-start" disabled={undoing} data-testid="environment-change-undo" onClick={() => void undoChange()}>
          {t("workspace.home.checks.edit.undo")}
        </Button>}
        {undoError === undefined ? null : <p role="alert" className="break-words text-destructive">{undoError}</p>}
      </div>}
      {hid === undefined ? null : <div role="status" data-testid="environment-hid" className="flex flex-wrap items-center gap-2 text-xs">
        <span>{t("workspace.home.checks.hid", { count: hid.count })}</span>
        <Button variant="outline" size="sm" data-testid="environment-hid-undo" onClick={() => {
          if (machine !== undefined) setHiddenModels(machine.machineId, hid.vendor, hid.previous);
          setHid(undefined);
        }}>{t("workspace.home.checks.edit.undo")}</Button>
      </div>}
      {findings.length > 0 ? <ul className="flex flex-col gap-2">
        {findings.map((finding) => <FindingRow key={finding.id} finding={finding} machine={machine} checking={checking} onRedetect={onRedetect} onRetest={onRetest} onReviewIdle={onReviewIdle} onEditConfig={onEditConfig} onHideModels={onHideModels} />)}
      </ul> : null}
      {cleanup && machine !== undefined ? <IdleWorktreesDialog machineId={machine.machineId} onClose={() => setCleanup(false)} /> : null}
      {reviewing !== undefined && machine !== undefined ? <ConfigEditDialog
        machineId={machine.machineId}
        edit={reviewing}
        onClose={() => setReviewing(undefined)}
        onDone={(result) => { setReviewing(undefined); setChange(result); setUndoError(undefined); onRedetect(); }}
      /> : null}
    </section>
  );
}

interface FixHandlers {
  onRedetect(): void;
  onRetest(vendor: Vendor): void;
  onReviewIdle(): void;
  onEditConfig(edit: ConfigEditMsg): void;
  onHideModels(vendor: Vendor, models: readonly string[]): void;
}

/** A finding's params as i18next options: `count` as a number, so a plural message picks its form. */
function messageOptions(params: Record<string, string> | undefined): TOptions {
  const options: Record<string, string | number> = { ...params };
  if (params?.count !== undefined && /^\d+$/.test(params.count)) options.count = Number(params.count);
  return options as TOptions;
}

function FindingRow({ finding, machine, checking, ...handlers }: {
  finding: EnvironmentFinding;
  machine: { machineId: string; name: string } | undefined;
  checking: boolean;
} & FixHandlers) {
  const t = useT();
  const Icon = ICONS[finding.severity];
  return (
    <li data-testid={`environment-finding-${finding.id}`} data-severity={finding.severity} className="flex items-start gap-2 text-sm">
      <Icon className={`mt-0.5 size-4 shrink-0 ${TONES[finding.severity]}`} aria-label={t(`workspace.home.checks.severity.${finding.severity}`)} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="break-words">{t(`workspace.home.checks.message.${finding.message}` as const, messageOptions(finding.params))}</p>
        {finding.detail === undefined ? null : <p className="break-words font-mono text-xs text-muted-foreground">{finding.detail}</p>}
        {finding.fix === undefined ? null : <FixButton fix={finding.fix} machine={machine} checking={checking} {...handlers} />}
      </div>
    </li>
  );
}

function FixButton({ fix, machine, checking, onRedetect, onRetest, onReviewIdle, onEditConfig, onHideModels }: {
  fix: CheckFix;
  machine: { machineId: string; name: string } | undefined;
  checking: boolean;
} & FixHandlers) {
  const t = useT();
  const platform = usePlatform();
  const [note, setNote] = useState<{ text: string; kind: "status" | "error" }>();
  const button = (label: string, run: () => void, disabled = false) => (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" className="self-start" disabled={disabled} onClick={run}>{label}</Button>
      {note === undefined ? null : note.kind === "error" ? (
        <span className="text-xs text-destructive" role="alert">{note.text}</span>
      ) : (
        <span className="text-xs text-muted-foreground" role="status">{note.text}</span>
      )}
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
        setNote(undefined);
        void platform.openExternal(fix.url).catch((cause: unknown) =>
          setNote({ kind: "error", text: String(cause instanceof Error ? cause.message : cause) }),
        );
      });
    case "reviewIdleWorktrees":
      return machine === undefined ? null : (
        <Button variant="outline" size="sm" className="self-start" data-testid="environment-fix-idle-worktrees" onClick={onReviewIdle}>
          {t("workspace.home.checks.fix.reviewIdleWorktrees")}
        </Button>
      );
    case "editConfig":
      return machine === undefined ? null : (
        <Button variant="outline" size="sm" className="self-start" data-testid="environment-fix-edit" onClick={() => onEditConfig(fix.edit)}>
          {t(fix.edit.action === "disable-mcp" ? "workspace.home.checks.fix.disableMcp" : "workspace.home.checks.fix.removeKey")}
        </Button>
      );
    case "hideModels":
      return machine === undefined ? null : (
        <Button variant="outline" size="sm" className="self-start" data-testid="environment-fix-hide-models" onClick={() => onHideModels(fix.vendor, fix.models)}>
          {t("workspace.home.checks.fix.hideModels", { count: fix.models.length })}
        </Button>
      );
    case "copyCommand":
      return button(t("workspace.home.checks.fix.copyCommand", { command: fix.command }), () => {
        const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
        if (!clipboard?.writeText) {
          setNote({ kind: "error", text: t("workspace.home.checks.copyUnavailable", { command: fix.command }) });
          return;
        }
        clipboard.writeText(fix.command).then(
          () => setNote({ kind: "status", text: t("workspace.home.copied") }),
          () => setNote({ kind: "error", text: t("workspace.home.checks.copyUnavailable", { command: fix.command }) }),
        );
      });
  }
}

