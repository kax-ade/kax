import { useId, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Cpu, FolderOpen, Monitor } from "lucide-react";
import { ProviderLabel } from "../ProviderIcon.js";
import { providerCan, type BranchPoint, type SessionSummary, type Vendor } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Textarea } from "../ui/textarea.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { COMPOSER_PILL, COMPOSER_PILL_ICON } from "../composer-chrome.js";
import { useAvailableModels } from "../useAvailableModels.js";
import { useChatListModel } from "../use-chat-list.js";
import { DRAFT_VENDORS, folderOptions, modelArgs, resolveModel } from "../draft/draftSpawn.js";
import { vendorSelectable } from "../draft/vendorSelectable.js";

/**
 * "Branch in new chat" (#1027): choose where the branch runs, then ask the daemon for it.
 *
 * The new-chat pickers' own pieces — the vendor list and its launchability verdicts, the machine's
 * advertised models, the folder list the draft offers, the composer pill triggers — so a branch is
 * chosen the way a new chat is. Not `DraftControls` itself: that row also carries a worktree run-in
 * and a permission mode, and a branch honours neither, so offering them would be offering controls
 * that silently do nothing.
 *
 * Defaults are the source's own: its vendor, its model, its machine, its folder. The line under the
 * controls says, before anything is sent, whether the conversation will continue natively or be
 * carried as a transcript — the difference a reader most needs to know about what they are making.
 */
export function BranchDialog({
  source,
  at,
  unresolvable = false,
  prefill,
  initialVendor,
  open,
  onOpenChange,
}: {
  source: SessionSummary;
  at: BranchPoint | undefined;
  /**
   * A message was chosen and its place could not be worked out. Refused here rather than sent
   * without `at`, which the daemon reads as "the whole conversation" — more than was asked for.
   */
  unresolvable?: boolean;
  prefill?: string | undefined;
  /** Start on another provider than the source's. For a scenario to show the transcript path. */
  initialVendor?: Vendor;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const controller = useController();
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const access = useSessionState((s) => s.machineAccess);
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const { hosts } = useChatListModel();

  /*
    Where the reader may start an agent. `write` on the relay's grid, or no answer at all — a local
    daemon has no grid, and a machine whose access is still being asked is left to the daemon's own
    gate (#867), which refuses what it must. Online only: a branch to a machine that cannot answer
    would wait out its whole deadline to say so.
  */
  const targets = useMemo(
    () =>
      machines.filter((machine) => {
        const permission = access.get(machine.machineId);
        return machine.online !== false && (permission === undefined || permission === "write");
      }),
    [machines, access],
  );

  // The source's machine when the reader may start chats there, else the first one they may.
  const [machineId, setMachineId] = useState(() =>
    targets.some((target) => target.machineId === source.machineId)
      ? source.machineId
      : (targets[0]?.machineId ?? source.machineId),
  );
  const startVendor = initialVendor ?? source.vendor;
  const startModel = startVendor === source.vendor ? source.model : undefined;
  const [vendor, setVendor] = useState<Vendor>(startVendor);
  const [model, setModel] = useState<string | undefined>(startModel);
  const [cwd, setCwd] = useState(() => (machineId === source.machineId ? source.cwd : ""));
  const [followUp, setFollowUp] = useState(prefill ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const followUpId = useId();

  // No reset effect: the pane mounts a fresh dialog for every opening (it is keyed), so a summary
  // refreshing underneath — another viewer changing the source's model — cannot wipe the choices or
  // re-arm Branch while a request is still out.

  const machine = machines.find((candidate) => candidate.machineId === machineId);
  const sameMachine = machineId === source.machineId;
  const models = useAvailableModels(machineId, vendor);
  const resolvedModel = resolveModel(model, models);
  const folders = useMemo(() => {
    const host = hosts.find((candidate) => candidate.machineId === machineId);
    const options = folderOptions(
      host?.paths ?? [],
      projects.filter((project) => project.machineId === machineId),
    ).map((option) => option.path);
    return sameMachine && !options.includes(source.cwd) ? [source.cwd, ...options] : options;
  }, [hosts, machineId, projects, sameMachine, source.cwd]);

  // Another machine has none of this one's folders, so the folder is re-chosen with the machine.
  function pickMachine(next: string) {
    setMachineId(next);
    setCwd(next === source.machineId ? source.cwd : "");
  }

  const native = sameMachine && vendor === source.vendor && (!providerCan(vendor, "forkNeedsSameFolder") || cwd === source.cwd);
  const method = native
    ? t("session.branch.methodFork", { vendor })
    : sameMachine
      ? t("session.branch.methodSeeded", { vendor })
      : t("session.branch.methodSeededMachine");
  const description = at === undefined
    ? t("session.branch.dialogFromLatest")
    : at.side === "user"
      ? t("session.branch.dialogFromPrompt")
      : t("session.branch.dialogFromMessage");
  const targetValid =
    targets.some((target) => target.machineId === machineId)
    && vendorSelectable(machine, undefined, vendor).selectable;
  const blocked = busy || unresolvable || !targetValid || cwd.trim() === "";

  async function submit() {
    if (blocked) return;
    setBusy(true);
    setError(undefined);
    try {
      await controller.branchSession({
        sourceSessionId: source.sessionId,
        vendor,
        machineId,
        ...(at === undefined ? {} : { at }),
        // `default` is the machine's own default, which the daemon applies when no model is named —
        // the new-chat row drops the sentinel for the same reason (`modelArgs`).
        ...modelArgs(resolvedModel),
        ...(sameMachine && cwd === source.cwd ? {} : { cwd: cwd.trim() }),
        ...(followUp.trim() === "" ? {} : { followUp }),
      });
      onOpenChange(false);
    } catch (failure) {
      setError(t("session.branch.failed", { reason: failure instanceof Error ? failure.message : String(failure) }));
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="max-w-lg" data-testid="branch-dialog">
        <DialogHeader>
          <DialogTitle>{t("session.branch.dialogTitle")}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-1.5">
          <Select value={machineId} onValueChange={pickMachine} disabled={busy}>
            <SelectTrigger aria-label={t("session.branch.machineAria")} className={COMPOSER_PILL}>
              <Monitor className={COMPOSER_PILL_ICON} aria-hidden />
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {targets.map((target) => (
                <SelectItem key={target.machineId} value={target.machineId}>
                  {target.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={vendor}
            disabled={busy}
            onValueChange={(next) => {
              setVendor(next as Vendor);
              // The model goes with the provider, as in the new-chat row: one vendor's id is not
              // something the other can be asked for.
              setModel(next === source.vendor ? source.model : undefined);
            }}
          >
            <SelectTrigger aria-label={t("spawn.draft.providerAria")} className={COMPOSER_PILL}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DRAFT_VENDORS.map((candidate) => {
                const verdict = vendorSelectable(machine, undefined, candidate);
                return (
                  <SelectItem key={candidate} value={candidate} disabled={!verdict.selectable}>
                    <ProviderLabel machineId={machineId} vendor={candidate} label={candidate} />
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>

          <Select value={resolvedModel ?? ""} onValueChange={setModel} disabled={busy || models.length === 0}>
            <SelectTrigger aria-label={t("spawn.draft.modelAria")} className={COMPOSER_PILL}>
              <Cpu className={COMPOSER_PILL_ICON} aria-hidden />
              <SelectValue placeholder={t("spawn.draft.modelPlaceholder")} />
            </SelectTrigger>
            <SelectContent>
              {models.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {folders.length > 0 ? (
            <Select value={cwd} onValueChange={setCwd} disabled={busy}>
              <SelectTrigger aria-label={t("session.branch.folderAria")} className={cn(COMPOSER_PILL, "max-w-[16rem]")}>
                <FolderOpen className={COMPOSER_PILL_ICON} aria-hidden />
                <SelectValue placeholder={t("session.branch.folderPlaceholder")} />
              </SelectTrigger>
              <SelectContent>
                {folders.map((path) => (
                  <SelectItem key={path} value={path}>
                    {path === source.cwd && sameMachine ? `${path} (${t("session.branch.folderSame")})` : path}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              aria-label={t("session.branch.folderAria")}
              placeholder={t("session.branch.folderPlaceholder")}
              value={cwd}
              disabled={busy}
              onChange={(event) => setCwd(event.target.value)}
              className="h-7 max-w-[16rem] text-xs"
            />
          )}
        </div>

        <p className="text-xs text-muted-foreground" data-testid="branch-method">{method}</p>

        <div className="flex flex-col gap-1">
          <label htmlFor={followUpId} className="text-xs font-medium text-foreground">
            {t("session.branch.followUpLabel")}
          </label>
          <Textarea
            id={followUpId}
            rows={3}
            value={followUp}
            disabled={busy}
            placeholder={t("session.branch.followUpPlaceholder")}
            onChange={(event) => setFollowUp(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void submit();
            }}
          />
        </div>

        {!unresolvable && !targetValid ? (
          <p className="text-xs text-muted-foreground">{t("session.branch.pickTarget")}</p>
        ) : null}
        {unresolvable ? (
          <p role="alert" className="text-xs text-destructive">
            {t("session.branch.unresolvable")}
          </p>
        ) : null}
        {error === undefined ? null : (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
            {t("session.branch.cancel")}
          </Button>
          <Button size="sm" disabled={blocked} onClick={() => void submit()} data-testid="branch-submit">
            {busy ? t("session.branch.submitting") : t("session.branch.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
