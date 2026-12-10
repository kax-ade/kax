import { useEffect, useMemo, useState } from "react";
import { GitFork, X } from "lucide-react";
import { relayAuthenticate, type MachineKeyPinStore } from "@cadre/transport/client";
import { boxSeal, convertPublicKey, convertSecretKey } from "@cadre/crypto";
import type { ArchiveForkRequest, KeyGrant } from "@cadre/protocol";
import {
  ArchiveReadError,
  isPureRawArchive,
  unwrapArchiveSessionKey,
  verifyMachineKeyPin,
  type DecryptInputs,
} from "../crypto/archive-reader.js";
import { forkArchive, getArchiveContents, getMachineRelayKey, postKeyGrant } from "../relay/archive.js";
import { localMachineKeyPins } from "../relay/machineKeyPins.js";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { RELAY_OFFLINE_TOOLTIP, useRelayOffline } from "./relayOffline.js";
import { selectActiveServer, type JoinedServer } from "../store/context.js";
import type { SessionState } from "../store/store.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import { Tooltip } from "./ui/tooltip.js";

export interface ForkTargetMachine {
  machineId: string;
  name: string;
  publicKey: string;
  online?: boolean;
}

export interface ForkSessionDialogProps {
  sessionId: string;
  cwd?: string;
  targetMachines: ForkTargetMachine[];
  onClose: () => void;
  onForked?: (newSessionId: string) => void;
  fetchImpl?: typeof fetch;
  newSessionId?: () => string;
  /** Producing machine ID from caller context outside `/contents`, verified against the response (#927). */
  expectedMachineId?: string;
  /** Injectable TOFU pin store; production defaults to `localMachineKeyPins(server.relayUrl)`. */
  machineKeyPins?: MachineKeyPinStore;
}

type ForkServer = JoinedServer & { accessToken?: string };

export function ForkSessionDialog({
  sessionId,
  cwd,
  targetMachines,
  onClose,
  onForked,
  fetchImpl = fetch,
  newSessionId: makeNewSessionId = defaultNewSessionId,
  expectedMachineId,
  machineKeyPins,
}: ForkSessionDialogProps) {
  const t = useT();
  const server = useSessionState(selectForkServer);
  const [targetMachineId, setTargetMachineId] = useState(targetMachines[0]?.machineId ?? "");
  const [cwdInput, setCwdInput] = useState(cwd ?? "");
  const [busy, setBusy] = useState(false);
  // Forking reads the archive and posts a key grant - both relay calls (`relay/archive.ts`).
  const relayOffline = useRelayOffline();
  const [error, setError] = useState<string>();
  const [successSessionId, setSuccessSessionId] = useState<string>();

  useEffect(() => {
    if (targetMachineId && targetMachines.some((machine) => machine.machineId === targetMachineId)) return;
    setTargetMachineId(targetMachines[0]?.machineId ?? "");
  }, [targetMachineId, targetMachines]);

  useEffect(() => {
    setCwdInput(cwd ?? "");
  }, [cwd]);

  const targetMachine = useMemo(
    () => targetMachines.find((machine) => machine.machineId === targetMachineId),
    [targetMachineId, targetMachines],
  );

  async function submit(): Promise<void> {
    if (!server || !targetMachine || busy) return;
    setBusy(true);
    setError(undefined);
    setSuccessSessionId(undefined);

    try {
      const token = server.accessToken ?? await relayAuthenticate(
        server.relayUrl,
        server.publicKey,
        server.secretKey,
        fetchImpl,
      );
      const contents = await getArchiveContents(server.relayUrl, token, sessionId, fetchImpl);
      const pins = machineKeyPins ?? localMachineKeyPins(server.relayUrl);
      const newId = makeNewSessionId();
      if (!isPureRawArchive(contents)) {
        const relayGrantPublicKey = contents.archive.machineId
          ? await getMachineRelayKey(server.relayUrl, token, contents.archive.machineId, fetchImpl)
          : undefined;
        const sessionKey = unwrapArchiveSessionKey(contents, {
          ...localKeyInputs(server),
          machineKeyPins: pins,
          ...(relayGrantPublicKey !== undefined ? { relayGrantPublicKey } : {}),
          ...(expectedMachineId !== undefined ? { expectedMachineId } : {}),
        });
        // #881 / #927: Authenticate target machine's public key against the local TOFU pin store
        // before sealing the plaintext session key to it.
        verifyMachineKeyPin(pins, targetMachine.machineId, targetMachine.publicKey, "fork target machine");
        const targetPublicKey = convertPublicKey(targetMachine.publicKey);
        if (targetPublicKey === null) throw new Error("invalid target machine key");
        const senderSecretKey = convertSecretKey(server.secretKey);
        const sealed = boxSeal(sessionKey, targetPublicKey, senderSecretKey);
        const grant: KeyGrant = {
          scope: "session",
          machineId: targetMachine.machineId,
          sessionId: newId,
          granteeUserId: server.userId,
          boxedKey: sealed.ciphertext,
          nonce: sealed.nonce,
          senderPublicKey: server.publicKey,
        };
        await postKeyGrant(server.relayUrl, token, grant, fetchImpl);
      } else if (expectedMachineId !== undefined && contents.archive.machineId !== expectedMachineId) {
        throw new ArchiveReadError(
          "machine-key-mismatch",
          `archive ${contents.archive.sessionId} reports machineId ${contents.archive.machineId ?? "(missing)"}, expected ${expectedMachineId}`,
        );
      }
      const trimmedCwd = cwdInput.trim();
      const forkBody: ArchiveForkRequest = {
        targetMachineId: targetMachine.machineId,
        newSessionId: newId,
        ...(trimmedCwd.length > 0 ? { cwd: trimmedCwd } : {}),
      };
      await forkArchive(server.relayUrl, token, sessionId, forkBody, fetchImpl);
      setSuccessSessionId(newId);
      onForked?.(newId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-md">
        <DialogHeader className="flex-row items-center justify-between space-y-0 text-left">
          <DialogTitle>{t("session.forkSessionDialog.title")}</DialogTitle>
          <Button variant="ghost" size="icon" aria-label={t("session.forkSessionDialog.closeAria")} onClick={onClose}>
            <X aria-hidden className="h-4 w-4" />
          </Button>
        </DialogHeader>

        <div className="flex flex-col gap-3 text-sm">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`fork-target-${sessionId}`} className="text-xs">
              {t("session.forkSessionDialog.targetMachineLabel")}
            </Label>
            <Select value={targetMachineId} onValueChange={setTargetMachineId} disabled={targetMachines.length === 0}>
              <SelectTrigger id={`fork-target-${sessionId}`} aria-label={t("session.forkSessionDialog.targetMachineAria")}>
                <SelectValue placeholder={t("session.forkSessionDialog.noMachines")} />
              </SelectTrigger>
              <SelectContent>
                {targetMachines.map((machine) => (
                  <SelectItem key={machine.machineId} value={machine.machineId}>
                    {/* The whole entry is one key, not a name with a translated suffix bolted on:
                        a parenthesised qualifier does not sit after the noun in every language. */}
                    {machine.online === false
                      ? t("session.forkSessionDialog.machineOffline", { name: machine.name })
                      : machine.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`fork-cwd-${sessionId}`} className="text-xs">
              {t("session.forkSessionDialog.cwdLabel")}
            </Label>
            <Input
              id={`fork-cwd-${sessionId}`}
              aria-label={t("session.forkSessionDialog.cwdAria")}
              className="font-mono md:text-xs"
              value={cwdInput}
              onChange={(event) => setCwdInput(event.target.value)}
            />
          </div>

          {/* A fork reads an archive and posts a key grant, both relay calls, so an outage refuses
              it - and it must be refused *here* rather than failing after the reader has filled in
              a target and a working directory. */}
          <Tooltip label={relayOffline ? t(RELAY_OFFLINE_TOOLTIP) : undefined} anchorClassName="w-full">
            <Button
              disabled={busy || !server || !targetMachine || relayOffline}
              aria-busy={busy}
              aria-describedby={relayOffline ? `fork-offline-${sessionId}` : undefined}
              className="w-full"
              onClick={() => void submit()}
            >
              <GitFork aria-hidden className="h-4 w-4" />
              {busy ? t("session.forkSessionDialog.forking") : t("session.forkSessionDialog.fork")}
            </Button>
          </Tooltip>
          {/* Said, not only hovered: a disabled Button takes no pointer or focus, so its title is unreachable. */}
          {relayOffline ? <p id={`fork-offline-${sessionId}`} className="text-xs text-muted-foreground">{t(RELAY_OFFLINE_TOOLTIP)}</p> : null}

          {/* Always mounted, so the confirmation is announced when it arrives. */}
          <p role="status" className="text-xs text-muted-foreground empty:hidden">
            {successSessionId ? t("session.forkSessionDialog.forkRequested", { sessionId: successSessionId }) : ""}
          </p>
          {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function defaultNewSessionId(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `session-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function localKeyInputs(server: ForkServer): DecryptInputs {
  const out: DecryptInputs = {};
  const usk = server.usk ?? server.recoverySecretKey;
  if (usk !== undefined) out.uskB64 = usk;
  out.deviceSecretKeyB64 = server.secretKey;
  return out;
}

function selectForkServer(state: SessionState): ForkServer | undefined {
  const server = selectActiveServer(state);
  if (!server) return undefined;
  const identity = state.contexts.get(state.active.contextId)?.identity;
  const out: ForkServer = { ...server };
  if (identity?.accessToken !== undefined) out.accessToken = identity.accessToken;
  if (out.usk === undefined && identity?.usk !== undefined) out.usk = identity.usk;
  if (out.recoverySecretKey === undefined && identity?.recoverySecretKey !== undefined) {
    out.recoverySecretKey = identity.recoverySecretKey;
  }
  if (out.recoveryPublicKey === undefined && identity?.recoveryPublicKey !== undefined) {
    out.recoveryPublicKey = identity.recoveryPublicKey;
  }
  return out;
}
