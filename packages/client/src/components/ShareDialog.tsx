import { useState } from "react";
import { relayAuthenticate } from "@cadre/transport/client";
import type { ShareRole } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { selectActiveServer } from "../store/context.js";
import { useT } from "../i18n/index.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

export function ShareDialog({ machineId, onClose, fetchImpl }: { machineId: string; onClose: () => void; fetchImpl?: typeof fetch }) {
  const t = useT();
  const server = useSessionState(selectActiveServer);
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<ShareRole>("collaborator");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!server || !userId.trim()) return;
    setError(undefined);
    setBusy(true);
    const doFetch = fetchImpl ?? fetch;
    try {
      const token = await relayAuthenticate(server.relayUrl, server.publicKey, server.secretKey, doFetch);
      const res = await doFetch(`${server.relayUrl}/machines/${machineId}/shares`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ userId: userId.trim(), role }),
      });
      // Translated inside the handler, never at module scope: a resolved string there would freeze
      // the language at import.
      if (!res.ok) throw new Error(t("spawn.shareDialog.failed", { status: res.status }));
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
          <DialogTitle className="text-sm">{t("spawn.shareDialog.title", { machineId })}</DialogTitle>
          <Button variant="ghost" size="icon" aria-label={t("spawn.shareDialog.closeAria")} onClick={onClose}>
            <span aria-hidden>x</span>
          </Button>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-sm">
          <Label htmlFor={`share-user-${machineId}`} className="text-xs">{t("spawn.shareDialog.userLabel")}</Label>
          {/* `userId` is the field's own name on the wire, not a word - it stays as it is. */}
          <Input id={`share-user-${machineId}`} aria-label={t("spawn.shareDialog.userAria")} placeholder="userId" value={userId} onChange={(e) => setUserId(e.target.value)} />
          <Label htmlFor={`share-role-${machineId}`} className="text-xs">{t("spawn.shareDialog.roleLabel")}</Label>
          <Select value={role} onValueChange={(v) => setRole(v as ShareRole)}>
            <SelectTrigger id={`share-role-${machineId}`} aria-label={t("spawn.shareDialog.roleAria")}><SelectValue /></SelectTrigger>
            <SelectContent>
              {/*
                The two `ShareRole` values, rendered as they travel. `SharePanel` prints the role the
                relay sends back beside its own picker, so translating one end would make the list
                disagree with the control that wrote it - see the note in `catalogs/en/spawn.ts`.
              */}
              <SelectItem value="collaborator">collaborator</SelectItem>
              <SelectItem value="observer">observer</SelectItem>
            </SelectContent>
          </Select>
          <Button disabled={busy || !userId.trim() || !server} onClick={() => void submit()}>{t("spawn.shareDialog.shareCta")}</Button>
          {error ? <p className="text-[10px] text-destructive">{error}</p> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
