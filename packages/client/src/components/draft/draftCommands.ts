/**
 * The `/` menu in a new-chat draft: what it offers, and what a command typed there does.
 *
 * A draft has no session, so two things a live composer takes for granted are answered here
 * instead. **What to offer** comes from `commands.list` — the machine, vendor and folder the draft
 * has chosen, re-asked when any of the three changes — and falls back to CADRE's own six when the
 * daemon cannot answer, which is what the composer offered before the command existed. **What a
 * command does** goes through the same `parseSlashInput` the session composer uses, and then
 * through {@link draftIntent}, which says which of the three things a draft can do with the result:
 * change itself (`/model`), spawn and run the command once the session exists (`/goal`, `/loop`),
 * or refuse with a reason (everything a session would need to already exist for).
 *
 * See `docs/superpowers/specs/2026-09-08-slash-menu-everywhere-design.md` §4.
 */

import { useEffect, useState } from "react";
import type { SlashCommand, Vendor } from "@cadre/protocol";
import type { TFunction } from "i18next";
import type { Controller, FirstIntent } from "../../store/controller.js";
import { CADRE_COMMANDS } from "../transcript/slashCommands.js";
import type { SlashIntent } from "../transcript/slashCommands.js";

/**
 * CADRE's built-in commands, offered while (or because) the daemon has not said.
 *
 * `/model` unrefused: the draft's model control is what `/model <id>` sets, and that works on every
 * vendor — session-only commands (including `/compact`) are refused in drafts by
 * {@link draftLocalRefusal}.
 */
export const CADRE_FALLBACK: readonly SlashCommand[] = CADRE_COMMANDS.map((name) => ({ name, source: "cadre" }));

/**
 * What this draft's `/` menu offers, for its current machine, vendor and folder.
 *
 * Held in component state rather than the store: it is a fact about one pane's current choice of
 * three things, and a store slice would be a third copy of it. The key guards against a late
 * answer: a reply about the folder the reader has since moved away from is not shown over the new
 * one. Until the answer lands the fallback stands, so the menu is never empty for want of a reply.
 */
export function useDraftCommands(
  controller: Pick<Controller, "listCommands">,
  machineId: string,
  vendor: Vendor | undefined,
  cwd: string | undefined,
): readonly SlashCommand[] {
  const [state, setState] = useState<{ key: string; commands: readonly SlashCommand[] }>();
  // A JSON tuple rather than a joined string: a path may contain any separator a join would pick.
  const key = JSON.stringify([machineId, vendor ?? null, cwd ?? null]);
  useEffect(() => {
    if (vendor === undefined || cwd === undefined) return;
    let live = true;
    controller
      .listCommands(machineId, vendor, cwd)
      .then((commands) => {
        if (live) setState({ key, commands });
      })
      .catch(() => {
        if (live) setState({ key, commands: CADRE_FALLBACK });
      });
    return () => {
      live = false;
    };
  }, [controller, machineId, vendor, cwd, key]);
  return state?.key === key ? state.commands : CADRE_FALLBACK;
}

/**
 * Before a session exists there is nothing to diff, review or list — so the surfaces are
 * refused in a draft, with the sentence the session composer uses for a command that cannot run in
 * its pane. Read by the menu (to grey the row) and by the send (to refuse), which is what keeps a
 * row from being shown as available and then refused a moment later.
 */
export function draftLocalRefusal(t: TFunction): (name: string) => string | undefined {
  return (name) =>
    name === "diff"
      || name === "review"
      || name === "mcp"
      || name === "compact"
      || name === "status"
      || name === "new"
      || name === "1m"
      || name === "init"
      ? t("session.commands.refusedOnSend", { name })
      : undefined;
}

/** What a draft does with a parsed `/` line. */
export type DraftOutcome =
  /** The draft changes itself; nothing is spawned. */
  | { kind: "model"; id: string }
  /** Open the machine sharing settings surface (#998 §2). */
  | { kind: "share" }
  /** Spawn with no first message; the intent runs when `created` lands. */
  | { kind: "spawn"; intent: FirstIntent }
  /** Nothing happens, and this is why — the composer's reason line, already localised. */
  | { kind: "problem"; message: string };

/**
 * The draft's reading of a {@link SlashIntent}, one arm per kind so a new intent kind is a
 * compile error here rather than a silent fall-through into "spawn with it as text".
 */
export function draftIntent(intent: SlashIntent, t: TFunction): DraftOutcome {
  const refuse = (name: string): DraftOutcome => ({ kind: "problem", message: t("session.commands.refusedOnSend", { name }) });
  switch (intent.kind) {
    case "compact":
      return refuse("compact");
    case "init":
      return refuse("init");
    case "newChat":
      return refuse("new");
    case "longContext":
      return refuse("1m");
    case "model":
      return { kind: "model", id: intent.id };
    case "openModelPicker":
      // The argument stage lists the roster the moment `/model ` is typed, so a bare `/model` is
      // told what it is missing rather than given a second control for the same choice.
      return { kind: "problem", message: t("session.commands.needsArgument", { name: "model" }) };
    case "goal":
      return { kind: "spawn", intent: { kind: "goal", objective: intent.objective } };
    case "goalStatus":
      return { kind: "spawn", intent: { kind: "goalStatus", status: intent.status } };
    case "loop":
      return { kind: "spawn", intent: { kind: "loop", prompt: intent.prompt, schedule: intent.schedule } };
    case "loopStatus":
      return { kind: "spawn", intent: { kind: "loopStatus", status: intent.status } };
    case "surface":
      return intent.surface === "share" ? { kind: "share" } : refuse(intent.surface);
    case "refused":
      return refuse(intent.name);
    case "unsupported":
      return { kind: "problem", message: t("session.commands.unsupported", { name: intent.name }) };
    case "needsArgument":
      return { kind: "problem", message: t("session.commands.needsArgument", { name: intent.name }) };
    case "needsInterval":
      return { kind: "problem", message: t("session.commands.needsInterval", { name: intent.name }) };
    case "tooLong":
      return { kind: "problem", message: t("session.commands.tooLong", { limit: intent.limit }) };
    default: {
      const never: never = intent;
      return never;
    }
  }
}
