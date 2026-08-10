import { useCallback, useEffect, useState } from "react";
import type { ShareRole } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { selectActiveRelayAccount } from "../store/context.js";
import { NotOwnerError, createShare, listShares, listUsers, type RelayUserInfo, type ShareInfo } from "../relay/shares.js";

/** Owner-side share management for one machine (3R GUI). fetchImpl is a test seam. */
export function SharePanel({ machineId, fetchImpl }: { machineId: string; fetchImpl?: typeof fetch }) {
  const account = useSessionState(selectActiveRelayAccount);
  const [shares, setShares] = useState<ShareInfo[]>();
  const [users, setUsers] = useState<RelayUserInfo[]>([]);
  const [notOwner, setNotOwner] = useState(false);
  const [error, setError] = useState<string>();
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<ShareRole>("collaborator");

  const reload = useCallback(async () => {
    if (!account) return;
    const identity = { userId: account.userId, publicKey: account.publicKey, secretKey: account.secretKey };
    try {
      const [shareList, userList] = await Promise.all([
        listShares(account.relayUrl, identity, machineId, fetchImpl),
        listUsers(account.relayUrl, identity, fetchImpl),
      ]);
      setShares(shareList);
      setUsers(userList.filter((user) => user.userId !== account.userId));
      setUserId((prev) => prev || (userList.find((u) => u.userId !== account.userId)?.userId ?? ""));
    } catch (err) {
      if (err instanceof NotOwnerError) setNotOwner(true);
      else setError(err instanceof Error ? err.message : String(err));
    }
  }, [account, machineId, fetchImpl]);

  useEffect(() => { void reload(); }, [reload]);

  async function share() {
    if (!account || !userId) return;
    setError(undefined);
    const identity = { userId: account.userId, publicKey: account.publicKey, secretKey: account.secretKey };
    try {
      await createShare(account.relayUrl, identity, machineId, userId, role, fetchImpl);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  if (!account) return null;
  if (notOwner) return <p className="px-2 py-1 text-xs text-muted-foreground">only this machine's owner can manage shares</p>;
  /**
   * The failure is checked *before* the pending state, and that order is the whole fix.
   *
   * A failed `listShares`/`listUsers` sets `error` and never sets `shares`, so a `!shares` test
   * taken first matches the failure too - and said "loading..." forever, while the error render
   * below it was unreachable. There is nothing in flight after a rejection; the panel has to say
   * what went wrong and offer the retry.
   */
  if (error !== undefined && !shares) {
    return (
      <div className="flex flex-col items-start gap-1 px-2 py-1 text-xs">
        <p className="text-destructive">Could not load the shares for this machine: {error}</p>
        <button
          type="button"
          className="rounded-md border border-border px-2 py-0.5 hover:bg-accent"
          onClick={() => {
            setError(undefined);
            void reload();
          }}
        >
          Try again
        </button>
      </div>
    );
  }
  if (!shares) return <p className="px-2 py-1 text-xs text-muted-foreground">loading...</p>;

  return (
    <div className="ml-4 flex flex-col gap-1 border-l border-border py-1 pl-2">
      {shares.map((s) => (
        <span key={s.userId} className="text-xs text-muted-foreground">
          {s.displayName} - {s.role}
        </span>
      ))}
      {users.length === 0 ? (
        <span className="text-xs text-muted-foreground">no other enrolled users to share with</span>
      ) : (
        <form
          className="flex flex-col gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            void share();
          }}
        >
          <label className="text-xs text-muted-foreground">
            share with
            <select
              className="ml-1 rounded-md border border-border bg-background px-1 py-0.5 text-xs"
              value={userId}
              onChange={(event) => setUserId(event.target.value)}
            >
              {users.map((user) => (
                <option key={user.userId} value={user.userId}>
                  {user.online ? "online" : "offline"} - {user.displayName}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-muted-foreground">
            role
            <select
              className="ml-1 rounded-md border border-border bg-background px-1 py-0.5 text-xs"
              value={role}
              onChange={(event) => setRole(event.target.value as ShareRole)}
            >
              <option value="collaborator">collaborator</option>
              <option value="observer">observer</option>
            </select>
          </label>
          <button type="submit" className="self-start rounded-md bg-primary px-2 py-0.5 text-xs text-primary-foreground hover:opacity-90">
            share
          </button>
        </form>
      )}
      {error ? <span className="text-xs text-destructive">{error}</span> : null}
    </div>
  );
}
