import { useSessionState } from "../react/context.js";
import { LOCAL_CONTEXT_ID } from "./store.js";

/**
 * **Which machine is the box this window is running on**, or `undefined` when nothing says.
 *
 * The local context's roster holds exactly one row — this daemon — seeded as `"local"` and adopting
 * the daemon's real id when `daemon.info.result` states one. Both spellings address the same
 * machine, and either is the answer.
 *
 * # Why anything needs to ask
 *
 * A machine's *default* name lives in that machine's own `~/.cadre/config.json`, so the only app
 * that can edit it is the one running on that box. Two surfaces turn on the distinction: Settings ›
 * Connection edits it and must therefore address this box, and Machine Settings offers a way *to*
 * that page — but only for this box, because sending somebody to their own settings to change a
 * colleague's machine would edit the wrong machine and say it had worked.
 *
 * # It answers conservatively, and the failure direction is the safe one
 *
 * The local roster carries the id of the **stamped** binding — the first one — so a daemon bound to
 * several relays is recognised under that id alone. Viewing the same box under a second workspace's
 * id therefore reads as "not this box", and the caller offers no link where one would have been
 * correct. A missing link is a smaller wrong than a link that edits somebody else's machine, and the
 * client holds no binding list to do better with: `daemon.info.result.bindings` is not kept in the
 * store.
 */
export function useLocalMachineId(): string | undefined {
  return useSessionState((s) => [...(s.contexts.get(LOCAL_CONTEXT_ID)?.machines.keys() ?? [])][0]);
}
