import { useCallback, useEffect, useState } from "react";
import type { ShareRole } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { selectActiveServer } from "../store/context.js";
import { NotOwnerError, createShare, listShares, listUsers, type RelayUserInfo, type ShareInfo } from "../relay/shares.js";
import { useT } from "../i18n/index.js";

/** Owner-side share management for one machine (3R GUI). fetchImpl is a test seam. */
export function SharePanel({ machineId, fetchImpl }: { machineId: string; fetchImpl?: typeof fetch }) {
  const t = useT();
  const server = useSessionState(selectActiveServer);
  const [shares, setShares] = useState<ShareInfo[]>();
  const [users, setUsers] = useState<RelayUserInfo[]>([]);
  const [notOwner, setNotOwner] = useState(false);
  const [error, setError] = useState<string>();
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<ShareRole>("collaborator");

  const reload = useCallback(async () => {
    if (!server) return;
    const identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey };
    try {
      const [shareList, userList] = await Promise.all([
        listShares(server.relayUrl, identity, machineId, fetchImpl),
        listUsers(server.relayUrl, identity, fetchImpl),
      ]);
      setShares(shareList);
      setUsers(userList.filter((user) => user.userId !== server.userId));
      setUserId((prev) => prev || (userList.find((u) => u.userId !== server.userId)?.userId ?? ""));
    } catch (err) {
      if (err instanceof NotOwnerError) setNotOwner(true);
      else setError(err instanceof Error ? err.message : String(err));
    }
  }, [server, machineId, fetchImpl]);

  useEffect(() => { void reload(); }, [reload]);

  async function share() {
    if (!server || !userId) return;
    setError(undefined);
    const identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey };
    try {
      await createShare(server.relayUrl, identity, machineId, userId, role, fetchImpl);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  if (!server) return null;
  if (notOwner) return <p className="px-2 py-1 text-xs text-muted-foreground">{t("spawn.sharePanel.notOwner")}</p>;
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
        <p className="text-destructive">{t("spawn.sharePanel.loadError", { error })}</p>
        <button
          type="button"
          className="rounded-md px-2 py-0.5 hover:bg-accent"
          onClick={() => {
            setError(undefined);
            void reload();
          }}
        >
          {t("spawn.sharePanel.retry")}
        </button>
      </div>
    );
  }
  if (!shares) return <p className="px-2 py-1 text-xs text-muted-foreground">{t("spawn.sharePanel.loading")}</p>;

  return (
    <div className="ml-4 flex flex-col gap-1 py-1 pl-2">
      {shares.map((s) => (
        <span key={s.userId} className="text-xs text-muted-foreground">
          {t("spawn.sharePanel.shareRow", { name: s.displayName, role: s.role })}
        </span>
      ))}
      {users.length === 0 ? (
        <span className="text-xs text-muted-foreground">{t("spawn.sharePanel.noOtherUsers")}</span>
      ) : (
        <form
          className="flex flex-col gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            void share();
          }}
        >
          <label className="text-xs text-muted-foreground">
            {t("spawn.sharePanel.shareWithLabel")}
            <select
              className="ml-1 rounded-md bg-accent px-1 py-0.5 text-xs"
              value={userId}
              onChange={(event) => setUserId(event.target.value)}
            >
              {users.map((user) => (
                <option key={user.userId} value={user.userId}>
                  {user.online
                    ? t("spawn.sharePanel.userOnline", { name: user.displayName })
                    : t("spawn.sharePanel.userOffline", { name: user.displayName })}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-muted-foreground">
            {t("spawn.sharePanel.roleLabel")}
            <select
              className="ml-1 rounded-md bg-accent px-1 py-0.5 text-xs"
              value={role}
              onChange={(event) => setRole(event.target.value as ShareRole)}
            >
              {/* The `ShareRole` values as they travel; the rows above print the relay's own copy
                  of them, so only one spelling can exist. See `catalogs/en/spawn.ts`. */}
              <option value="collaborator">collaborator</option>
              <option value="observer">observer</option>
            </select>
          </label>
          <button type="submit" className="self-start rounded-md bg-primary px-2 py-0.5 text-xs text-primary-foreground hover:opacity-90">
            {t("spawn.sharePanel.shareCta")}
          </button>
        </form>
      )}
      {error ? <span className="text-xs text-destructive">{error}</span> : null}
    </div>
  );
}
