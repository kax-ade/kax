import { useState } from "react";
import { relayAuthenticate } from "@cadre/transport/client";
import type { ShareRole } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { selectActiveRelayAccount } from "../store/context.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

export function ShareDialog({ machineId, onClose, fetchImpl }: { machineId: string; onClose: () => void; fetchImpl?: typeof fetch }) {
  const account = useSessionState(selectActiveRelayAccount);
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<ShareRole>("collaborator");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!account || !userId.trim()) return;
    setError(undefined);
    setBusy(true);
    const doFetch = fetchImpl ?? fetch;
    try {
      const token = await relayAuthenticate(account.relayUrl, account.publicKey, account.secretKey, doFetch);
      const res = await doFetch(`${account.relayUrl}/machines/${machineId}/shares`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ userId: userId.trim(), role }),
      });
      if (!res.ok) throw new Error(`share failed: ${res.status}`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-sm">
        <DialogHeader className="flex-row items-center justify-between space-y-0 text-left">
          <DialogTitle className="text-sm">Share machine {machineId}</DialogTitle>
          <Button variant="ghost" size="icon" aria-label="close share" onClick={onClose}>
            <span aria-hidden>x</span>
          </Button>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-sm">
          <Label htmlFor={`share-user-${machineId}`} className="text-xs">Share with user</Label>
          <Input id={`share-user-${machineId}`} aria-label="share with user" placeholder="userId" value={userId} onChange={(e) => setUserId(e.target.value)} />
          <Label htmlFor={`share-role-${machineId}`} className="text-xs">Role</Label>
          <Select value={role} onValueChange={(v) => setRole(v as ShareRole)}>
            <SelectTrigger id={`share-role-${machineId}`} aria-label="share role"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="collaborator">collaborator</SelectItem>
              <SelectItem value="observer">observer</SelectItem>
            </SelectContent>
          </Select>
          <Button disabled={busy || !userId.trim() || !account} onClick={() => void submit()}>Share</Button>
          {error ? <p className="text-[10px] text-destructive">{error}</p> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
