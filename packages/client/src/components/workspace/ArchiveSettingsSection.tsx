import { useCallback, useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Eye, GitFork, Lock, ShieldAlert, Trash2 } from "lucide-react";
import { relayAuthenticate } from "@cadre/transport/client";
import type { ArchiveMode, WorkspaceArchiveSummary } from "@cadre/protocol";
import {
  getWorkspaceArchiveSettings,
  updateWorkspaceArchiveSettings,
  type WorkspaceArchiveSettings,
} from "../../relay/archive-settings.js";
import { deleteArchive, listWorkspaceArchives } from "../../relay/archive.js";
import { localMachineKeyPins } from "../../relay/machineKeyPins.js";
import { useSessionState } from "../../react/context.js";
import { selectActiveServer, type ActiveWorkspace, type JoinedServer } from "../../store/context.js";
import { ArchivedSessionView } from "../ArchivedSessionView.js";
import { ForkSessionDialog, type ForkTargetMachine } from "../ForkSessionDialog.js";
import { Button } from "../ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";
import { Tooltip } from "../ui/tooltip.js";

type StorageChoice = "distributed" | "relay:raw" | "relay:encrypted";

type ArchiveServer = JoinedServer & { accessToken?: string };

type PendingConfirmation = "enable-raw" | "raw-to-encrypted" | null;

const MIB = 1024 * 1024;

function selectArchiveServer(state: Parameters<typeof selectActiveServer>[0]): ArchiveServer | undefined {
  const server = selectActiveServer(state);
  if (!server) return undefined;
  const identity = state.contexts.get(state.active.contextId)?.identity;
  const out: ArchiveServer = { ...server };
  if (identity?.accessToken !== undefined) out.accessToken = identity.accessToken;
  if (out.usk === undefined && identity?.usk !== undefined) out.usk = identity.usk;
  if (out.recoverySecretKey === undefined && identity?.recoverySecretKey !== undefined) {
    out.recoverySecretKey = identity.recoverySecretKey;
  }
  return out;
}

function choiceFromSettings(settings: WorkspaceArchiveSettings): StorageChoice {
  if (!settings.archiveEnabled) return "distributed";
  return settings.archiveMode === "raw" ? "relay:raw" : "relay:encrypted";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MIB) return `${Number((bytes / 1024).toFixed(1))} KB`;
  if (bytes < 1024 * MIB) return `${Number((bytes / MIB).toFixed(1))} MB`;
  return `${Number((bytes / (1024 * MIB)).toFixed(2))} GB`;
}

function formatUpdatedAt(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return "";
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

/**
 * Workspace session storage & archive settings (#169).
 *
 * Surfaces the two-axis storage model:
 * - **Distributed** (`archiveEnabled = false`): transcripts stay on each daemon's disk.
 * - **Relay · Raw** (`archiveEnabled = true, archiveMode = "raw"`): plaintext transcripts stored on
 *   the relay with explicit consent and per-session honesty disclosure.
 * - **Relay · Encrypted** (`archiveEnabled = true, archiveMode = "encrypted"`): end-to-end encrypted
 *   transcripts sealed on the daemon before upload.
 *
 * Also lists workspace archives with View (`ArchivedSessionView`), Fork (`ForkSessionDialog`), and
 * owner-only Delete controls.
 */
export function ArchiveSettingsSection({
  workspace,
  canManage,
  fetchImpl = fetch,
}: {
  workspace: ActiveWorkspace;
  canManage: boolean;
  fetchImpl?: typeof fetch;
}) {
  const server = useSessionState(useShallow(selectArchiveServer));
  const machines = useSessionState((s) => s.machines);

  const [settings, setSettings] = useState<WorkspaceArchiveSettings>();
  const [archives, setArchives] = useState<WorkspaceArchiveSummary[]>([]);
  const [archivesError, setArchivesError] = useState<string>();
  const [workspaceTotalBytes, setWorkspaceTotalBytes] = useState<number>(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string>();

  const [choice, setChoice] = useState<StorageChoice>("distributed");
  const [retentionDays, setRetentionDays] = useState("0");
  const [quotaMiB, setQuotaMiB] = useState("0");
  const [quotaEdited, setQuotaEdited] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [savedNote, setSavedNote] = useState<string>();
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmation>(null);

  const [viewingArchive, setViewingArchive] = useState<WorkspaceArchiveSummary | null>(null);
  const [forkingArchive, setForkingArchive] = useState<WorkspaceArchiveSummary | null>(null);
  const [deletingArchive, setDeletingArchive] = useState<WorkspaceArchiveSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();

  const resolveToken = useCallback(async (): Promise<string> => {
    if (!server) throw new Error("No active relay server.");
    return server.accessToken ?? await relayAuthenticate(
      server.relayUrl,
      server.publicKey,
      server.secretKey,
      fetchImpl,
    );
  }, [server, fetchImpl]);

  const loadAll = useCallback(async () => {
    if (!server || !workspace.workspaceId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(undefined);
    setArchivesError(undefined);
    try {
      const token = await resolveToken();
      const [nextSettings, archivesResult] = await Promise.all([
        getWorkspaceArchiveSettings(server.relayUrl, token, workspace.workspaceId, fetchImpl),
        listWorkspaceArchives(server.relayUrl, token, workspace.workspaceId, fetchImpl).then(
          (ok) => ({ ok: true as const, value: ok }),
          (err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
        ),
      ]);
      setSettings(nextSettings);
      setChoice(choiceFromSettings(nextSettings));
      setRetentionDays(String(nextSettings.archiveRetentionDays ?? 0));
      const quotaBytes = nextSettings.archiveQuotaBytes ?? (archivesResult.ok ? archivesResult.value.quotaBytes : 0) ?? 0;
      setQuotaMiB(quotaBytes > 0 ? String(Number((quotaBytes / MIB).toFixed(2))) : "0");
      setQuotaEdited(false);
      if (archivesResult.ok) {
        setArchives(archivesResult.value.archives);
        setWorkspaceTotalBytes(archivesResult.value.totalBytes);
      } else {
        setArchives([]);
        setWorkspaceTotalBytes(0);
        setArchivesError(archivesResult.error);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [server, workspace.workspaceId, resolveToken, fetchImpl]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const allMachines = useMemo<ForkTargetMachine[]>(() => {
    if (!server) return [];
    const pins = localMachineKeyPins(server.relayUrl);
    const out: ForkTargetMachine[] = [];
    for (const machine of machines.values()) {
      const publicKey = pins.get(machine.machineId) ?? "";
      out.push({
        machineId: machine.machineId,
        name: machine.name,
        publicKey,
        online: machine.online,
      });
    }
    return out;
  }, [machines, server]);
  const pinnedTargetMachines = useMemo(
    () => allMachines.filter((m) => m.publicKey.length > 0),
    [allMachines],
  );

  const hasSealedArchives = useMemo(
    () => archives.some((archive) => archive.hasSealedChunks),
    [archives],
  );
  const currentChoice: StorageChoice = settings ? choiceFromSettings(settings) : "distributed";
  // §4.3: Once a workspace is in encrypted mode or holds sealed archives, switching to raw is
  // permanently forbidden (the relay refuses it with 409). If listing archives failed, fail closed
  // so the UI never invites a raw transition while sealed history cannot be verified.
  const rawForbidden = currentChoice !== "relay:raw"
    && (currentChoice === "relay:encrypted" || hasSealedArchives || archivesError !== undefined);
  const totalArchivedBytes = useMemo(
    () => Math.max(workspaceTotalBytes, archives.reduce((sum, item) => sum + (item.totalBytes || 0), 0)),
    [workspaceTotalBytes, archives],
  );
  const parsedRetention = Math.max(0, Math.floor(Number(retentionDays) || 0));
  const parsedQuotaBytes = quotaEdited
    ? Math.max(0, Math.round((Number(quotaMiB) || 0) * MIB))
    : (settings?.archiveQuotaBytes ?? 0);

  const commitSave = useCallback(async () => {
    if (!server || !workspace.workspaceId || !canManage) return;
    setSaving(true);
    setSaveError(undefined);
    setSavedNote(undefined);
    setPendingConfirm(null);
    try {
      const token = await resolveToken();
      const archiveEnabled = choice !== "distributed";
      const archiveMode: ArchiveMode | undefined =
        choice === "relay:raw" ? "raw" : choice === "relay:encrypted" ? "encrypted" : undefined;
      const updated = await updateWorkspaceArchiveSettings(
        server.relayUrl,
        token,
        workspace.workspaceId,
        {
          archiveEnabled,
          ...(archiveMode !== undefined ? { archiveMode } : {}),
          archiveRetentionDays: parsedRetention,
          ...(quotaEdited ? { archiveQuotaBytes: parsedQuotaBytes } : {}),
        },
        fetchImpl,
      );
      setSettings(updated);
      setChoice(choiceFromSettings(updated));
      setRetentionDays(String(updated.archiveRetentionDays ?? 0));
      setQuotaMiB(updated.archiveQuotaBytes ? String(Number((updated.archiveQuotaBytes / MIB).toFixed(2))) : "0");
      setQuotaEdited(false);
      setSavedNote("Archive settings saved.");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [server, workspace.workspaceId, canManage, resolveToken, choice, parsedRetention, quotaEdited, parsedQuotaBytes, fetchImpl]);

  function handleSaveClick(): void {
    if (!canManage || saving) return;
    // §5 decision 1: enabling raw mode requires explicit consent confirmation.
    if (choice === "relay:raw" && currentChoice !== "relay:raw") {
      setPendingConfirm("enable-raw");
      return;
    }
    // §4.3: raw -> encrypted is non-retroactive; require explicit acknowledgement.
    if (choice === "relay:encrypted" && currentChoice === "relay:raw") {
      setPendingConfirm("raw-to-encrypted");
      return;
    }
    void commitSave();
  }

  async function confirmDeleteRow(): Promise<void> {
    if (!server || !deletingArchive || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(undefined);
    try {
      const token = await resolveToken();
      await deleteArchive(server.relayUrl, token, deletingArchive.sessionId, fetchImpl);
      setArchives((prev) => prev.filter((item) => item.sessionId !== deletingArchive.sessionId));
      setDeletingArchive(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleteBusy(false);
    }
  }

  if (workspace.local || !workspace.workspaceId || !server) {
    return (
      <p className="text-xs text-muted-foreground">
        Relay archiving is only available for shared server workspaces. Local sessions stay on this machine&apos;s disk.
      </p>
    );
  }

  if (loading) {
    return <p className="text-xs text-muted-foreground">Loading archive settings…</p>;
  }

  if (loadError) {
    return (
      <div className="grid gap-2">
        <p role="alert" className="text-xs text-destructive">{loadError}</p>
        <div>
          <Button type="button" variant="outline" size="sm" onClick={() => void loadAll()}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  const switchingRelayToDistributed = currentChoice !== "distributed" && choice === "distributed";

  return (
    <div className="grid gap-5 text-sm">
      {settings?.storageConfigured === false ? (
        <div
          role="status"
          data-archive-storage-unconfigured
          className="rounded-md border border-warn/40 bg-warn/10 p-3 text-xs text-warn"
        >
          Object storage is not configured on this relay. Ask the server operator to configure S3 storage before relying on relay archives.
        </div>
      ) : null}

      <fieldset className="grid gap-2" disabled={!canManage || saving}>
        <legend className="text-xs font-medium">Session storage mode</legend>
        <p className="text-xs text-muted-foreground">
          Choose whether session transcripts stay only on each daemon&apos;s disk or are archived to this relay.
          Even in distributed mode, live session metadata (titles, machine presence, workspace membership) reaches the relay.
        </p>

        <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border p-3">
          <input
            type="radio"
            name="workspace-archive-storage-mode"
            value="distributed"
            checked={choice === "distributed"}
            onChange={() => setChoice("distributed")}
            className="mt-0.5"
          />
          <span className="grid gap-0.5">
            <span className="font-medium">Distributed (local only)</span>
            <span className="text-xs text-muted-foreground">
              Transcripts stay on each daemon&apos;s disk and are never uploaded to the relay. A lost daemon is a lost session.
            </span>
          </span>
        </label>

        <label
          className={`flex items-start gap-2.5 rounded-md border border-border p-3 ${rawForbidden ? "opacity-60" : "cursor-pointer"}`}
        >
          <input
            type="radio"
            name="workspace-archive-storage-mode"
            value="relay:raw"
            checked={choice === "relay:raw"}
            disabled={!canManage || saving || rawForbidden}
            onChange={() => setChoice("relay:raw")}
            className="mt-0.5"
          />
          <span className="grid gap-0.5">
            <span className="flex items-center gap-1.5 font-medium">
              <ShieldAlert aria-hidden className="h-3.5 w-3.5 text-warn" />
              Relay · Raw (plaintext)
            </span>
            <span className="text-xs text-muted-foreground">
              Transcripts are uploaded unencrypted to relay object storage (TLS in transit, optional server-side encryption at rest).
              The server operator and workspace owner can read transcripts. No recovery keys required.
            </span>
            {rawForbidden ? (
              <span data-raw-forbidden-note className="text-xs text-warn">
                Switching from encrypted to raw mode is disabled once a workspace uses encrypted archives.
              </span>
            ) : null}
          </span>
        </label>

        <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border p-3">
          <input
            type="radio"
            name="workspace-archive-storage-mode"
            value="relay:encrypted"
            checked={choice === "relay:encrypted"}
            onChange={() => setChoice("relay:encrypted")}
            className="mt-0.5"
          />
          <span className="grid gap-0.5">
            <span className="flex items-center gap-1.5 font-medium">
              <Lock aria-hidden className="h-3.5 w-3.5" />
              Relay · Encrypted (end-to-end)
            </span>
            <span className="text-xs text-muted-foreground">
              Transcripts are encrypted client-side on the daemon before upload. Without a relay grant key, the relay stores ciphertext only; in trusted workspaces where a relay grant key is configured, the relay holds a re-sealing wrap.
            </span>
          </span>
        </label>

        {switchingRelayToDistributed ? (
          <p role="status" className="rounded-md border border-border bg-accent/50 p-2.5 text-xs text-muted-foreground">
            Switching back to distributed stops new uploads. Existing relay archives remain readable (frozen) until deleted by their owner or expired by retention.
          </p>
        ) : null}
      </fieldset>

      <div className="grid items-start gap-3 border-t border-divider pt-4 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor="archive-retention-days" className="text-xs">Retention (days, 0 = keep indefinitely)</Label>
          <Input
            id="archive-retention-days"
            type="number"
            min={0}
            value={retentionDays}
            disabled={!canManage || saving}
            onChange={(event) => setRetentionDays(event.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="archive-quota-mib" className="text-xs">Workspace quota (MiB, 0 = unlimited)</Label>
          <Input
            id="archive-quota-mib"
            type="number"
            min={0}
            step="any"
            value={quotaMiB}
            disabled={!canManage || saving}
            onChange={(event) => {
              setQuotaMiB(event.target.value);
              setQuotaEdited(true);
            }}
          />
          <p className="text-xs text-muted-foreground">
            Current usage: {formatBytes(totalArchivedBytes)}
            {parsedQuotaBytes > 0 ? ` / ${formatBytes(parsedQuotaBytes)}` : ""}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" disabled={!canManage || saving} onClick={handleSaveClick}>
          {saving ? "Saving…" : "Save archive settings"}
        </Button>
        {!canManage ? (
          <span className="text-xs text-muted-foreground">Only workspace owners and admins can change archive settings.</span>
        ) : null}
        {savedNote ? <span role="status" className="text-xs text-muted-foreground">{savedNote}</span> : null}
        {saveError ? <span role="alert" className="text-xs text-destructive">{saveError}</span> : null}
      </div>

      {settings?.archiveEnabled && settings.archiveMode !== "raw" ? (
        <div className="grid gap-1 border-t border-divider pt-4 text-xs">
          <span className="font-medium">Recovery posture</span>
          <span className="text-muted-foreground">
            Mode: <span className="font-mono text-foreground">{settings.recoveryMode}</span>
            {settings.orgRecoveryPublicKey ? " · org recovery key configured" : ""}
          </span>
        </div>
      ) : null}

      <div className="grid gap-2 border-t border-divider pt-4">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-medium">Archived sessions ({archives.length})</h3>
          <Button type="button" variant="ghost" size="sm" onClick={() => void loadAll()}>
            Refresh
          </Button>
        </div>
        {archivesError ? (
          <p role="alert" className="text-xs text-destructive">
            Could not list archived sessions: {archivesError}
          </p>
        ) : archives.length === 0 ? (
          <p className="text-xs text-muted-foreground">No archived sessions in this workspace yet.</p>
        ) : (
          <ul className="grid gap-2" aria-label="workspace archives">
            {archives.map((archive) => {
              const rowMode = archive.hasRawChunks && archive.hasSealedChunks
                ? "mixed"
                : archive.hasRawChunks
                  ? "raw"
                  : "encrypted";
              const isOwner = archive.ownerUserId === server.userId;
              return (
                <li
                  key={archive.sessionId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5 text-xs"
                >
                  <div className="grid min-w-0 gap-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-mono font-medium">{archive.sessionId}</span>
                      <span className="rounded bg-accent px-1.5 py-0.5 text-2xs">{archive.vendor}</span>
                      <span
                        data-archive-row-mode={rowMode}
                        className={
                          rowMode === "encrypted"
                            ? "rounded bg-accent px-1.5 py-0.5 text-2xs text-muted-foreground"
                            : "rounded bg-warn/15 px-1.5 py-0.5 text-2xs text-warn"
                        }
                      >
                        {rowMode === "mixed" ? "Mixed (raw + encrypted)" : rowMode === "raw" ? "Plaintext" : "Encrypted"}
                      </span>
                      <span
                        className={
                          archive.status === "partial"
                            ? "rounded bg-warn/15 px-1.5 py-0.5 text-2xs text-warn"
                            : "rounded bg-accent px-1.5 py-0.5 text-2xs text-muted-foreground"
                        }
                      >
                        {archive.status}
                      </span>
                    </div>
                    <span className="text-muted-foreground">
                      {formatBytes(archive.totalBytes)} · {archive.chunkCount} chunks
                      {archive.updatedAt ? ` · ${formatUpdatedAt(archive.updatedAt)}` : ""}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`View archive ${archive.sessionId}`}
                      onClick={() => setViewingArchive(archive)}
                    >
                      <Eye aria-hidden className="h-3.5 w-3.5" />
                      View
                    </Button>
                    <Tooltip
                      label={
                        rowMode !== "raw" && pinnedTargetMachines.length === 0
                          ? "Connect to a target machine first so its signing key is pinned before forking an encrypted archive."
                          : undefined
                      }
                    >
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Fork archive ${archive.sessionId}`}
                        disabled={rowMode === "raw" ? allMachines.length === 0 : pinnedTargetMachines.length === 0}
                        onClick={() => setForkingArchive(archive)}
                      >
                        <GitFork aria-hidden className="h-3.5 w-3.5" />
                        Fork
                      </Button>
                    </Tooltip>
                    {isOwner ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="text-destructive"
                        aria-label={`Delete archive ${archive.sessionId}`}
                        onClick={() => {
                          setDeleteError(undefined);
                          setDeletingArchive(archive);
                        }}
                      >
                        <Trash2 aria-hidden className="h-3.5 w-3.5" />
                        Delete
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* §5 decision 1: Unmissable consent confirmation for enabling plaintext raw archiving. */}
      <Dialog open={pendingConfirm === "enable-raw"} onOpenChange={(open) => { if (!open) setPendingConfirm(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Enable plaintext relay archiving?</DialogTitle>
            <DialogDescription>
              In raw relay mode, session transcripts are uploaded without end-to-end encryption.
              The server operator and workspace owner can read transcript contents.
              {parsedRetention > 0
                ? ` Archives will be retained for ${parsedRetention} days unless deleted earlier by their owner.`
                : " Retention is currently set to indefinite (archives remain until deleted by their owner)."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setPendingConfirm(null)}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" onClick={() => void commitSave()}>
              I understand, enable raw archiving
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* §4.3: Non-retroactivity confirmation when transitioning raw -> encrypted. */}
      <Dialog open={pendingConfirm === "raw-to-encrypted"} onOpenChange={(open) => { if (!open) setPendingConfirm(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Switch to end-to-end encrypted archiving?</DialogTitle>
            <DialogDescription>
              This change is not retroactive. Existing plaintext chunks stay plaintext on the relay;
              only new turns and archives written after switching will be end-to-end encrypted.
              Once switched to encrypted mode, this workspace cannot return to raw mode.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setPendingConfirm(null)}>
              Cancel
            </Button>
            <Button type="button" onClick={() => void commitSave()}>
              Switch to encrypted
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Archive viewer dialog */}
      <Dialog open={viewingArchive !== null} onOpenChange={(open) => { if (!open) setViewingArchive(null); }}>
        <DialogContent className="flex h-[80vh] max-w-3xl flex-col overflow-hidden">
          <DialogHeader>
            <DialogTitle className="font-mono">
              {viewingArchive ? `Archive ${viewingArchive.sessionId}` : "Archive"}
            </DialogTitle>
          </DialogHeader>
          {viewingArchive ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <ArchivedSessionView
                sessionId={viewingArchive.sessionId}
                expectedMachineId={viewingArchive.machineId}
                fetchImpl={fetchImpl}
                canDelete={viewingArchive.ownerUserId === server.userId}
                onDeleted={() => {
                  const deletedId = viewingArchive.sessionId;
                  setViewingArchive(null);
                  setArchives((prev) => prev.filter((item) => item.sessionId !== deletedId));
                }}
                onFork={(viewingArchive.hasSealedChunks ? pinnedTargetMachines.length > 0 : allMachines.length > 0) ? () => {
                  const target = viewingArchive;
                  setViewingArchive(null);
                  setForkingArchive(target);
                } : undefined}
              />
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Archive fork dialog */}
      {forkingArchive ? (
        <ForkSessionDialog
          sessionId={forkingArchive.sessionId}
          expectedMachineId={forkingArchive.machineId}
          targetMachines={forkingArchive.hasSealedChunks ? pinnedTargetMachines : allMachines}
          fetchImpl={fetchImpl}
          onClose={() => setForkingArchive(null)}
          onForked={() => setForkingArchive(null)}
        />
      ) : null}

      {/* Owner-only delete confirmation dialog */}
      <Dialog open={deletingArchive !== null} onOpenChange={(open) => { if (!open && !deleteBusy) setDeletingArchive(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete archived session?</DialogTitle>
            <DialogDescription>
              This permanently deletes {deletingArchive?.sessionId} and all stored chunks from the relay. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          {deleteError ? <p role="alert" className="text-xs text-destructive">{deleteError}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={deleteBusy} onClick={() => setDeletingArchive(null)}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" disabled={deleteBusy} onClick={() => void confirmDeleteRow()}>
              {deleteBusy ? "Deleting…" : "Delete permanently"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
