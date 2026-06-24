import { useState } from "react";
import { relayAuthenticate } from "@cadre/transport/client";
import type { ShareRole } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";

export function ShareDialog({
  machineId,
  onClose,
  fetchImpl,
}: {
  machineId: string;
  onClose: () => void;
  fetchImpl?: typeof fetch;
}) {
  const relayUser = useSessionState((s) => s.relayUser);
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<ShareRole>("collaborator");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!relayUser || !userId.trim()) return;
    setError(undefined);
    setBusy(true);
    const doFetch = fetchImpl ?? fetch;

    try {
      const token = await relayAuthenticate(relayUser.relayUrl, relayUser.publicKey, relayUser.secretKey, doFetch);
      const res = await doFetch(`${relayUser.relayUrl}/machines/${machineId}/shares`, {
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
    <div className="rounded border border-border bg-background p-3 text-sm shadow-lg">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-xs font-medium">Share machine {machineId}</span>
        <button aria-label="close share" className="ml-auto text-xs text-muted-foreground" onClick={onClose} type="button">
          x
        </button>
      </div>
      <label className="mb-1 block text-xs" htmlFor={`share-user-${machineId}`}>
        Share with user
      </label>
      <input
        id={`share-user-${machineId}`}
        aria-label="share with user"
        className="mb-2 w-full rounded border border-border bg-background px-1 text-xs"
        placeholder="userId"
        value={userId}
        onChange={(e) => setUserId(e.target.value)}
      />
      <label className="mb-1 block text-xs" htmlFor={`share-role-${machineId}`}>
        Role
      </label>
      <select
        id={`share-role-${machineId}`}
        aria-label="share role"
        className="mb-2 w-full rounded border border-border bg-background px-1 text-xs"
        value={role}
        onChange={(e) => setRole(e.target.value as ShareRole)}
      >
        <option value="collaborator">collaborator</option>
        <option value="observer">observer</option>
      </select>
      <button
        className="w-full rounded bg-primary px-2 py-1 text-xs text-primary-foreground disabled:opacity-50"
        disabled={busy || !userId.trim() || !relayUser}
        onClick={() => void submit()}
        type="button"
      >
        Share
      </button>
      {error ? <p className="mt-1 text-[10px] text-destructive">{error}</p> : null}
    </div>
  );
}
