/**
 * Who somebody is, as far as this client can tell.
 *
 * Deliberately fed from **data the client already holds** — the share roster, presence, the session
 * list — and not from a new relay route. Everything worth saying about a colleague in this context
 * is already on the wire for other reasons, and a profile endpoint would be a second source of truth
 * for a display name that is already synced.
 *
 * The interesting case is the one where it can say almost nothing: a mention minted on another relay
 * names a `userId` from a namespace this client cannot resolve. Saying so plainly is the point — the
 * alternative is a name with no explanation, which reads as a bug.
 */

import { useMemo } from "react";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";

/** A relay role as the share roster spells it, narrowed to what this surface prints. */
function roleLabel(t: ReturnType<typeof useT>, effective: string | undefined): string | undefined {
  if (effective === undefined || effective === "none") return undefined;
  return t(`session.profile.role.${effective}` as never);
}

export function UserProfile({
  userId,
  fallbackName,
}: {
  userId: string;
  /**
   * The name the mention was written under, when this relay cannot resolve `userId` itself.
   *
   * Without it this pane headed a foreign user with their raw id while stating underneath that "only
   * the name they were mentioned under is known" -- so the one fact it claimed to have was the one
   * thing it did not show. Ranked *below* both live sources, since a resolvable user's current name
   * beats any snapshot.
   */
  fallbackName?: string;
}) {
  const t = useT();
  const presence = useSessionState((s) => s.presence);
  const knownUsers = useSessionState((s) => s.knownUsers);
  const me = useSessionState((s) => s.userId);
  const mentions = useSessionState((s) => s.mentions);

  const found = useMemo(() => {
    /*
      Presence first, and it answers two questions at once: whether they are attached *right now*,
      and their name as a live client reports it. `knownUsers` is the fallback and is where somebody
      who has detached still has a name -- it accumulates rather than pruning, which is what makes an
      hour-old mention still nameable.
    */
    for (const viewers of presence.values()) {
      const viewer = viewers.find((candidate) => candidate.userId === userId);
      if (viewer !== undefined) return { name: viewer.name, online: true, effective: viewer.role };
    }
    const known = knownUsers.get(userId);
    if (known !== undefined) return { name: known.name, online: false, effective: undefined };
    return undefined;
  }, [userId, presence, knownUsers]);

  /** How many chats this person is currently owed an answer in, as far as this client has been told. */
  const owed = useMemo(() => {
    let total = 0;
    for (const pending of mentions.values()) total += pending[userId] ?? 0;
    return total;
  }, [mentions, userId]);

  const role = roleLabel(t, found?.effective);
  // The heading only. A snapshot says nothing about status or access, so it deliberately does not
  // become a `found` -- the "not in this relay" panel still has to appear beneath it.
  const heading = found?.name ?? fallbackName ?? userId;

  return (
    <div className="mx-auto flex max-w-md flex-col gap-4 p-6" data-cadre-profile={userId}>
      <header className="flex items-center gap-3">
        <span
          aria-hidden
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted text-sm font-medium"
        >
          {heading.slice(0, 2).toUpperCase()}
        </span>
        <div className="min-w-0">
          <h1 className="truncate text-base font-medium">{heading}</h1>
          {/* The id, always, and not only as a fallback. Two people can share a display name, and
              this pane is reached by clicking a name in a message — so the id is what tells the
              reader which of them they are looking at. */}
          <p className="truncate text-xs text-muted-foreground">{userId}</p>
        </div>
      </header>

      {found === undefined ? (
        /* The sentence this pane exists for. A `userId` is minted by a relay and one machine can be
           bound to several at once, so an unresolvable id is the *expected* outcome for a mention
           made elsewhere — not an error, and not something to render as a blank profile. */
        <p role="note" className="rounded-md bg-muted/60 p-3 text-sm text-muted-foreground">
          {t("session.profile.unknown")}
        </p>
      ) : (
        <dl className="flex flex-col gap-2 text-sm">
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-muted-foreground">{t("session.profile.status")}</dt>
            <dd className={cn("font-medium", found.online ? "text-ok" : "text-muted-foreground")}>
              {found.online ? t("session.profile.online") : t("session.profile.offline")}
            </dd>
          </div>
          {role !== undefined ? (
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">{t("session.profile.access")}</dt>
              <dd className="font-medium">{role}</dd>
            </div>
          ) : null}
          {owed > 0 ? (
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">{t("session.profile.owed")}</dt>
              <dd className="font-medium">{t("session.profile.owedCount", { count: owed })}</dd>
            </div>
          ) : null}
        </dl>
      )}

      {userId === me ? (
        <p className="text-xs italic text-muted-foreground">{t("session.profile.isYou")}</p>
      ) : null}
    </div>
  );
}
