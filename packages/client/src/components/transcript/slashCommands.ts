/**
 * What a CADRE command means, and what typing one should do.
 *
 * # One parser, at one place
 *
 * This is consulted at the composer's **send** seam and nowhere else. Choosing a row from the menu
 * only writes text (`/model ` with the caret past the space, so an argument can follow), because a
 * reader can equally type the whole line by hand and press Enter without the menu ever opening. Two
 * places deciding what `/goal x` means is how one path dispatches and the other sends the words to
 * the agent — the shape `mentions.rs` warns about for `is_held`: "two call sites deciding this
 * independently is how a message ends up logged as held on one path and sent on the other."
 *
 * # What is not here
 *
 * Which commands *exist* — that is the daemon's advertisement (`session.commands`), because it
 * depends on the vendor's capabilities and on what the working directory holds. This module knows
 * only what to **do** with the ones CADRE implements, and answers `undefined` for everything else,
 * which means "send it as text and let the vendor decide".
 */

import type { LoopSchedule, SlashCommand, SlashCommandRefusal, Vendor } from "@cadre/protocol";

/**
 * The longest objective the engine accepts, from the goal/loop design §5.
 *
 * Checked here as well as there because a refusal the reader sees before the message leaves is
 * worth more than one that arrives as a session error after it.
 */
export const OBJECTIVE_LIMIT = 4_000;

/**
 * Every command CADRE implements, and therefore every `cadre` name this build can dispatch.
 *
 * Exported so the daemon's advertisement can be *checked* against it in a test rather than trusted:
 * a name in one list and not the other is the version-skew case {@link parseSlashInput} answers
 * with `unsupported`.
 */
export const CADRE_COMMANDS = [
  "goal",
  "loop",
  "model",
  "compact",
  "init",
  "new",
  "status",
  "1m",
  "share",
  "diff",
  "review",
  "mcp",
] as const;
export type CadreCommand = (typeof CADRE_COMMANDS)[number];

/**
 * The ones that take something after the name, and therefore have a grammar to show.
 *
 * A separate list rather than an empty hint for the others: the i18n catalogue requires every
 * English leaf to be a non-empty string with a Chinese counterpart, and a blank entry is
 * indistinguishable from a translation somebody forgot. The menu consults this before asking for a
 * key, so `session.commands.hint.*` exists for exactly these commands.
 */
export const COMMANDS_WITH_ARGUMENTS = ["goal", "loop", "model", "1m", "init"] as const;
export type CommandWithArguments = (typeof COMMANDS_WITH_ARGUMENTS)[number];

/**
 * The words a command's first argument may be, offered as rows once the name is complete.
 *
 * Static and small on purpose. `goal` takes free text or a status word; `loop` takes a period or a
 * status word — the periods here are the ones a person reaches for, while the engine accepts any
 * `Ns|Nm|Nh` (see {@link parseSlashInput}); `model`'s candidates come from outside, the machine's
 * roster, so it has no entry; `1m` takes `on` or `off`; `init` takes optional free-text guidance.
 * Free text still wins everywhere: a word that matches none of these closes the menu rather than
 * standing in the way of it.
 */
export const ARGUMENT_WORDS: Readonly<Record<CommandWithArguments, readonly string[]>> = {
  goal: ["pause", "resume", "clear"],
  loop: ["5m", "10m", "30m", "1h", "pause", "resume", "clear"],
  model: [],
  "1m": ["on", "off"],
  init: [],
};

/** A surface a command opens rather than a change it makes. */
export type SlashSurface = "diff" | "review" | "mcp" | "status" | "share";

/** Per-vendor repository instruction file targeted by `/init` (#998 §2). */
export function initTargetFile(vendor: Vendor): string {
  switch (vendor) {
    case "claude":
      return "CLAUDE.md";
    case "codex":
      return "AGENTS.md";
    case "gemini":
      return "GEMINI.md";
  }
}

/** Build the uniform `/init` instruction prompt targeting the vendor's own guidance file. */
export function buildInitPrompt(
  vendor: Vendor,
  guidance: string,
  copy?: { base: string; focusLabel: string },
): string {
  const target = initTargetFile(vendor);
  const base = copy?.base
    ?? `Analyze this codebase and create or update ${target} with concise, accurate repository architecture, build/test commands, and development conventions.`;
  const focusLabel = copy?.focusLabel ?? "Additional focus";
  const extra = guidance.trim();
  return extra === "" ? base : `${base}\n\n${focusLabel}: ${extra}`;
}

/** What the composer should do about a line beginning with `/`. */
export type SlashIntent =
  | { kind: "compact" }
  | { kind: "init"; guidance: string }
  | { kind: "newChat" }
  | { kind: "longContext"; enabled: boolean }
  | { kind: "model"; id: string }
  | { kind: "openModelPicker" }
  | { kind: "goal"; objective: string }
  | { kind: "goalStatus"; status: "active" | "paused" | "cleared" }
  | { kind: "loop"; prompt: string; schedule: LoopSchedule }
  | { kind: "loopStatus"; status: "active" | "paused" | "cleared" }
  | { kind: "surface"; surface: SlashSurface }
  /** Advertised, but not available on this session. Carries the daemon's reason to be localised. */
  | { kind: "refused"; name: string; refusal: SlashCommandRefusal }
  /** Advertised as CADRE's, and this build has no idea what it is. See the module header. */
  | { kind: "unsupported"; name: string }
  | { kind: "needsArgument"; name: CadreCommand }
  /** `/loop <prompt>` with no period. See the `loop` arm for why this is refused rather than sent. */
  | { kind: "needsInterval"; name: "loop" }
  | { kind: "tooLong"; name: CadreCommand; limit: number };

/** `clear` / `pause` / `resume`, as the protocol spells the states they ask for. */
function statusWord(argument: string): "active" | "paused" | "cleared" | undefined {
  switch (argument) {
    case "clear":
      return "cleared";
    case "pause":
      return "paused";
    case "resume":
      return "active";
    default:
      return undefined;
  }
}

/**
 * `5m`, `90s`, `2h` → seconds. `undefined` when the word is not a period at all.
 *
 * **Not clamped here.** The engine bounds the period to `[60, 86_400]`, and doing it in both places
 * would be two authorities for one rule — the client would have to be updated in step with a daemon
 * it can be older than. Parsing faithfully and letting the daemon clamp keeps the answer in one
 * place.
 */
function intervalSeconds(word: string): number | undefined {
  const match = /^(\d+)([smh])$/u.exec(word);
  if (match === null) return undefined;
  const count = Number(match[1]);
  if (!Number.isSafeInteger(count) || count <= 0) return undefined;
  const unit = match[2];
  return unit === "s" ? count : unit === "m" ? count * 60 : count * 3_600;
}

/**
 * What to do about `text`, or `undefined` to send it to the agent unchanged.
 *
 * `commands` is the session's advertisement. It decides two things this module cannot: whether a
 * name is CADRE's at all (a vendor's `/compact` must travel as text), and whether it is available
 * here (`/model` is refused where the vendor cannot change model in place).
 */
export function parseSlashInput(
  text: string,
  commands: readonly SlashCommand[],
): SlashIntent | undefined {
  /*
    Offset 0 of the draft, matching `findSlashQuery` exactly. The menu and the dispatch have to
    agree about what a command is, or a completion offers something Enter will not do.
  */
  if (!text.startsWith("/")) return undefined;
  const body = text.slice(1);
  const space = body.search(/\s/u);
  const name = space === -1 ? body : body.slice(0, space);
  const argument = (space === -1 ? "" : body.slice(space)).trim();

  const advertised = commands.find((command) => command.name === name);
  // Fallback for older daemons that did not advertise `compact` as a CADRE command yet
  // (either absent or passed through with `source: "vendor"`).
  if (name === "compact" && advertised?.source !== "cadre") {
    return argument === "" ? { kind: "compact" } : { kind: "unsupported", name };
  }
  // Not ours: an advertised vendor command, or one nobody advertised. Both are text.
  if (advertised === undefined || advertised.source !== "cadre") return undefined;
  // Available, but not here. The reason is the daemon's; the sentence is the client's.
  if (advertised.refusal !== undefined) {
    return { kind: "refused", name, refusal: advertised.refusal };
  }

  switch (name) {
    case "compact":
      return argument === "" ? { kind: "compact" } : { kind: "unsupported", name };

    case "init":
      return { kind: "init", guidance: argument };

    case "new":
      return { kind: "newChat" };

    case "1m": {
      const normalized = argument.toLowerCase();
      if (normalized === "on") return { kind: "longContext", enabled: true };
      if (normalized === "off") return { kind: "longContext", enabled: false };
      return { kind: "needsArgument", name: "1m" };
    }

    case "model":
      // Any id, verbatim. See the test: nothing in the stack validates one.
      return argument === "" ? { kind: "openModelPicker" } : { kind: "model", id: argument };

    case "goal": {
      const status = statusWord(argument);
      if (status !== undefined) return { kind: "goalStatus", status };
      if (argument === "") return { kind: "needsArgument", name: "goal" };
      if (argument.length > OBJECTIVE_LIMIT) {
        return { kind: "tooLong", name: "goal", limit: OBJECTIVE_LIMIT };
      }
      return { kind: "goal", objective: argument };
    }

    case "loop": {
      const status = statusWord(argument);
      if (status !== undefined) return { kind: "loopStatus", status };
      if (argument === "") return { kind: "needsArgument", name: "loop" };
      /*
        The first word is a period if it reads as one, and the prompt is everything after it.

        This does mean `/loop 5m of work` schedules every five minutes with the prompt "of work"
        rather than pacing itself against the words "5m of work" — an ambiguity inherited from the
        grammar the goal/loop design specifies (`/loop <interval> <prompt>`), and resolved the way a
        reader typing an interval expects. Writing `/loop  5m of work` does not escape it; a prompt
        that must start with a period-shaped word is not expressible, and is not worth a syntax.
      */
      const [first = "", ...rest] = argument.split(/\s+/u);
      const everySeconds = intervalSeconds(first);
      /*
        No period is refused here rather than sent as `{ mode: "dynamic" }` (#752). A self-paced loop
        is out of the alpha: the daemon refuses it ("not supported yet", `automation_ops.rs`), because
        nothing yet sets the delay a dynamic loop waits for. Sending it would put that refusal in the
        transcript after the fact; saying what to type instead is the useful answer, and it costs the
        reader nothing they had.
      */
      if (everySeconds === undefined) return { kind: "needsInterval", name: "loop" };
      const prompt = rest.join(" ");
      if (prompt === "") return { kind: "needsArgument", name: "loop" };
      return { kind: "loop", prompt, schedule: { mode: "interval", everySeconds } };
    }

    case "diff":
    case "review":
    case "mcp":
    case "status":
    case "share":
      // An argument to a command that takes none is ignored rather than refused: there is nothing
      // it could mean, and refusing would make a stray keystroke cost the reader their command.
      return { kind: "surface", surface: name };

    default:
      /*
        Advertised as CADRE's, and unknown here — a newer daemon talking to an older GUI.

        **Refused rather than forwarded**, which is the whole reason this arm exists. Falling
        through to `undefined` would type `/diff` into the message and hand it to the agent, which
        is precisely the leak that shadowing a vendor command is meant to prevent, arriving by
        version skew instead.
      */
      return { kind: "unsupported", name };
  }
}
