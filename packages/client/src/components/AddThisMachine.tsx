import { useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { useT } from "../i18n/index.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";

/**
 * The one control that turns "I joined this server" into "I can work on my own box" (#51).
 *
 * Sits where `MachineSpawnButton`'s `+` sits, on the pending host row, and is deliberately the same
 * glyph: from the user's side it is the same act — start a session on that machine — and the fact
 * that a relay identity has to be minted first is machinery, not a decision they were asked to make.
 * The button says what it does in its label and title; it does not ask.
 *
 * Split from `MachineSpawnButton` rather than folded into it because the two share nothing but the
 * icon. That one opens a dialog synchronously against an id it already has; this one runs a network
 * round trip, can fail with a sentence worth reading, and has no id until it succeeds. One component
 * doing both would be a component whose every branch is `pending ? … : …`.
 */
export function AddThisMachineButton({
  name,
  busy,
  onAdd,
}: {
  /** What the row calls this machine, so the accessible name matches what is on screen. */
  name: string;
  /** True while *any* enrolment is in flight — the hook holds one busy latch for the app. */
  busy: boolean;
  onAdd: () => Promise<void>;
}) {
  const t = useT();
  /*
    Local, in addition to `busy`, so a second click cannot start a second enrolment in the window
    between this click and the shared latch being observed. `addThisMachine` refuses a concurrent call
    anyway (it returns `null`), but a refusal renders as a failed click, and the honest report of a
    click already in flight is a disabled button.
  */
  const [clicked, setClicked] = useState(false);
  const inFlight = busy || clicked;

  return (
    <button
      type="button"
      aria-label={t("session.chatList.addThisMachineAria")}
      title={inFlight ? t("session.chatList.addingThisMachine") : t("session.chatList.addThisMachineTitle")}
      disabled={inFlight}
      aria-busy={inFlight}
      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50 disabled:hover:bg-transparent ${HIT_TARGET_24}`}
      onClick={() => {
        setClicked(true);
        // Cleared either way: a refusal leaves the row on screen with its error beneath it, and a
        // button that stayed disabled would make the retry impossible.
        void onAdd().finally(() => setClicked(false));
      }}
    >
      {inFlight ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
      ) : (
        <Plus className="h-3.5 w-3.5" aria-hidden />
      )}
      <span className="sr-only">{name}</span>
    </button>
  );
}
