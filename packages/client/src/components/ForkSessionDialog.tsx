import { useEffect, useMemo, useState } from "react";
import { GitFork, X } from "lucide-react";
import { relayAuthenticate } from "@cadre/transport/client";
import { boxSeal, convertPublicKey, convertSecretKey } from "@cadre/crypto";
import type { ArchiveForkRequest, KeyGrant } from "@cadre/protocol";
import { unwrapArchiveSessionKey, type DecryptInputs } from "../crypto/archive-reader.js";
import { forkArchive, getArchiveContents, postKeyGrant } from "../relay/archive.js";
import { useSessionState } from "../react/context.js";
import { selectActiveRelayAccount, type PersistedRelayAccount } from "../store/context.js";
import type { SessionState } from "../store/store.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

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
}

type ForkAccount = PersistedRelayAccount & { accessToken?: string };

export function ForkSessionDialog({
  sessionId,
  cwd,
  targetMachines,
  onClose,
  onForked,
  fetchImpl = fetch,
  newSessionId: makeNewSessionId = defaultNewSessionId,
}: ForkSessionDialogProps) {
  const account = useSessionState(selectForkAccount);
  const [targetMachineId, setTargetMachineId] = useState(targetMachines[0]?.machineId ?? "");
  const [cwdInput, setCwdInput] = useState(cwd ?? "");
  const [busy, setBusy] = useState(false);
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
    if (!account || !targetMachine || busy) return;
    setBusy(true);
    setError(undefined);
    setSuccessSessionId(undefined);

    try {
      const token = account.accessToken ?? await relayAuthenticate(
        account.relayUrl,
        account.publicKey,
        account.secretKey,
        fetchImpl,
      );
      const contents = await getArchiveContents(account.relayUrl, token, sessionId, fetchImpl);
      const sessionKey = unwrapArchiveSessionKey(contents, localKeyInputs(account));
      const targetPublicKey = convertPublicKey(targetMachine.publicKey);
      if (targetPublicKey === null) throw new Error("invalid target machine key");
      const senderSecretKey = convertSecretKey(account.secretKey);
      const newId = makeNewSessionId();
      const sealed = boxSeal(sessionKey, targetPublicKey, senderSecretKey);
      const grant: KeyGrant = {
        scope: "session",
        machineId: targetMachine.machineId,
        sessionId: newId,
        granteeUserId: account.userId,
        boxedKey: sealed.ciphertext,
        nonce: sealed.nonce,
        senderPublicKey: account.publicKey,
      };
      await postKeyGrant(account.relayUrl, token, grant, fetchImpl);
      const trimmedCwd = cwdInput.trim();
      const forkBody: ArchiveForkRequest = {
        targetMachineId: targetMachine.machineId,
        newSessionId: newId,
        ...(trimmedCwd.length > 0 ? { cwd: trimmedCwd } : {}),
      };
      await forkArchive(account.relayUrl, token, sessionId, forkBody, fetchImpl);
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
          <DialogTitle className="text-sm">Fork archived session</DialogTitle>
          <Button variant="ghost" size="icon" aria-label="close fork session" onClick={onClose}>
            <X aria-hidden className="h-4 w-4" />
          </Button>
        </DialogHeader>

        <div className="flex flex-col gap-3 text-sm">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`fork-target-${sessionId}`} className="text-xs">Target machine</Label>
            <Select value={targetMachineId} onValueChange={setTargetMachineId} disabled={targetMachines.length === 0}>
              <SelectTrigger id={`fork-target-${sessionId}`} aria-label="target machine">
                <SelectValue placeholder="No machines" />
              </SelectTrigger>
              <SelectContent>
                {targetMachines.map((machine) => (
                  <SelectItem key={machine.machineId} value={machine.machineId}>
                    {machine.name}{machine.online === false ? " (offline)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`fork-cwd-${sessionId}`} className="text-xs">Working directory</Label>
            <Input
              id={`fork-cwd-${sessionId}`}
              aria-label="fork cwd"
              value={cwdInput}
              onChange={(event) => setCwdInput(event.target.value)}
            />
          </div>

          <Button disabled={busy || !account || !targetMachine} aria-busy={busy} onClick={() => void submit()}>
            <GitFork aria-hidden className="h-4 w-4" />
            {busy ? "Forking" : "Fork"}
          </Button>

          {successSessionId ? (
            <p className="text-xs text-muted-foreground">Fork requested: {successSessionId}</p>
          ) : null}
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function defaultNewSessionId(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `session-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function localKeyInputs(account: ForkAccount): DecryptInputs {
  const out: DecryptInputs = {};
  const usk = account.usk ?? account.recoverySecretKey;
  if (usk !== undefined) out.uskB64 = usk;
  out.deviceSecretKeyB64 = account.secretKey;
  return out;
}

function selectForkAccount(state: SessionState): ForkAccount | undefined {
  const account = selectActiveRelayAccount(state);
  if (!account) return undefined;
  const identity = state.contexts.get(state.active.contextId)?.identity;
  const out: ForkAccount = { ...account };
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
