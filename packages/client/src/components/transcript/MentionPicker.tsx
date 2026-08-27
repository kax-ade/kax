/**
 * The `@` button beside the composer, and the list it opens.
 *
 * ## Why a button rather than inline autocomplete
 *
 * The composer is `ComposerPrimitive.Input`, a textarea whose value and caret assistant-ui owns.
 * Intercepting `@` inline would mean racing that ownership on every keystroke to place a popover at a
 * caret this component cannot see. A button reaches the same outcome — the writer names somebody
 * without typing an id — and it also works for a name the writer cannot spell, which inline matching
 * does not.
 *
 * Choosing somebody appends `@Name ` and records the **identity**. Where that token ends up is
 * resolved at send time by `mentionDraft.ts`, for reasons stated there.
 */

import { useState } from "react";
import { AtSign } from "lucide-react";
import { useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING } from "../ui/focus.js";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.js";
import type { PickedUser } from "./mentionDraft.js";

/**
 * Who can be named in this session, online first.
 *
 * The union the design calls for (D2): everybody attached right now, plus everybody the directory
 * knows. `knownUsers` is what makes an **offline** colleague appear at all, and that is the case the
 * feature exists for — you @ somebody precisely because they are not watching.
 *
 * The reader is excluded. Mentioning yourself badges nobody and holds your own message back, which
 * is a way to write a note but not a thing to offer in a list of people to ask for help.
 */
function useMentionable(sessionId: string): (PickedUser & { online: boolean })[] {
  const presence = useSessionState((s) => s.presence);
  const knownUsers = useSessionState((s) => s.knownUsers);
  const servers = useSessionState((s) => s.servers);
  const activeContextId = useSessionState((s) => s.active.contextId);
  const me = useSessionState((s) => s.userId);

  const relayUrl = servers.find((server) => server.serverId === activeContextId)?.relayUrl;
  const online = new Set((presence.get(sessionId) ?? []).map((viewer) => viewer.userId));
  const out: (PickedUser & { online: boolean })[] = [];
  for (const viewer of presence.get(sessionId) ?? []) {
    if (viewer.userId === me) continue;
    out.push({ userId: viewer.userId, name: viewer.name, relayUrl, online: true });
  }
  for (const known of knownUsers.values()) {
    if (known.userId === me || online.has(known.userId)) continue;
    out.push({ userId: known.userId, name: known.name, relayUrl, online: false });
  }
  // Online first, then by name, so the list does not reorder itself as people come and go mid-click.
  return out.sort((a, b) =>
    a.online === b.online ? a.name.localeCompare(b.name) : a.online ? -1 : 1,
  );
}

export function MentionPicker({
  sessionId,
  onPick,
  disabled = false,
}: {
  sessionId: string;
  /** Called with the chosen person. The caller appends the token and remembers the identity. */
  onPick: (user: PickedUser) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const people = useMentionable(sessionId);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        disabled={disabled || people.length === 0}
        aria-label={t("session.mentions.pickerAria")}
        className={cn(
          "flex h-control shrink-0 items-center rounded-md px-2 text-muted-foreground hover:text-foreground disabled:opacity-50",
          FOCUS_RING,
        )}
      >
        <AtSign className="size-4" aria-hidden />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-56 p-1">
        <ul className="flex flex-col">
          {people.map((person) => (
            <li key={person.userId}>
              <button
                type="button"
                className={cn(
                  "flex w-full min-w-0 items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent",
                  FOCUS_RING,
                )}
                onClick={() => {
                  onPick(person);
                  setOpen(false);
                }}
              >
                <span className="min-w-0 truncate">{person.name}</span>
                <span
                  className={cn(
                    "shrink-0 text-[10px]",
                    person.online ? "text-ok" : "text-muted-foreground",
                  )}
                >
                  {person.online
                    ? t("session.mentions.pickerOnline")
                    : t("session.mentions.pickerOffline")}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
