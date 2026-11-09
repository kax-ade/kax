/**
 * The places the sidebar can send you, between the workspace title and the chat list.
 *
 * # Why it sits there
 *
 * The Plugin Store, Machine settings and Archived are all *about the scope named directly above
 * them* - the machine switcher. Search, which spans every machine in the workspace, is the icon
 * beside the switcher instead (owner, 2026-10-28). Below the title and above the chat list is the one spot that reads as
 * "this scope, these things"; below the chat list it would read as a footer, and in the dropdown
 * (where two of the three used to live) it reads as nowhere at all.
 *
 * # Why the rows are toggles
 *
 * A row that only ever opened would leave the close button as the sole way back, and the second
 * press of a control that is visibly already on is a request to turn it off in every other part of
 * this app. `aria-current="page"` marks the open one, which is the affordance the retired workspace
 *  settings modal used for its section nav.
 *
 * # Why there is no workspace Settings row
 *
 * The row that used to open workspace settings is **Machine settings** now (owner, 2026-10-19), and
 * workspace settings -- with Members a rail entry inside it -- is reached from the machine switcher's
 * menu alone. Two doors to one page put two marks on it and two places to keep in step.
 */

import { Fragment, useId } from "react";
import { Archive, Puzzle, Search, Settings, SquarePen } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useT, type MessageKey } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { useSessionState } from "../react/context.js";
import type { ConnectionState } from "../store/context.js";
import { useOpenNewChat } from "./newChat.js";
import { requestSearch } from "../search/intent.js";
import { describeCombo } from "./SessionHeader.js";
import { FOCUS_RING } from "./ui/focus.js";
import { Tooltip } from "./ui/tooltip.js";
import { useMachineRoster } from "./use-sidebar-tree.js";
import { closeMachineSettingsDialog, useMachineSettingsDialog, type MachineSettingsRequest } from "./machine/machineSettingsDialogStore.js";
import {
  closeWorkspaceDialog,
  openMachineSettings,
  openWorkspacePage,
  useWorkspaceDialog,
  type WorkspaceDialog,
} from "./workspacePages/route.js";

/**
 * Where a row goes: a page by name, or `machineSettings`, the settings page of **the machine the
 * switcher names** (owner, 2026-10-19). Workspace settings is not a row: the switcher's menu is its
 * one entrance, so the sidebar does not offer a second door to it.
 */
type NavTarget = "plugins" | "archived" | "machineSettings";

/** The machine a row acts on: the switcher's, as `useMachineRoster` resolves it. */
type RowMachine = { machineId: string; name: string; known: boolean } | undefined;

/**
 * Is this row's destination the one on screen?
 *
 * Machine settings is a dialog (owner, 2026-10-20), marked only while **the switcher's machine's**
 * dialog is open. Another machine's settings, opened from workspace settings or a project, is not this
 * row's: marking it would make the next press close that dialog instead of opening the one the row is
 * named for.
 */
function isOpen(open: WorkspaceDialog | undefined, dialog: MachineSettingsRequest | undefined, target: NavTarget, machine: RowMachine): boolean {
  if (target === "machineSettings") return dialog !== undefined && dialog.machineId === machine?.machineId;
  return open?.page === target;
}

/** A second press closes, as before. */
function toggle(open: WorkspaceDialog | undefined, dialog: MachineSettingsRequest | undefined, target: NavTarget, machine: RowMachine): void {
  if (isOpen(open, dialog, target, machine)) {
    if (target === "machineSettings") closeMachineSettingsDialog();
    else closeWorkspaceDialog();
  } else if (target === "machineSettings") {
    // Refused with a reason before it gets here when there is no machine (`machineSettingsReason`).
    if (machine !== undefined) openMachineSettings({ machineId: machine.machineId, machineName: machine.name, section: "general" });
  } else openWorkspacePage(target);
}

/**
 * Why Machine settings cannot open, or `undefined` when it can: no machine in the roster, or a
 * synthetic row the roster does not name -- the same two refusals New chat gives, for the same reason.
 */
function machineSettingsReason(machine: RowMachine, t: ReturnType<typeof useT>): string | undefined {
  if (machine === undefined) return t("workspace.nav.machineSettingsNoMachine");
  if (!machine.known) return t("project.projectActions.newChatUnknown", { machine: machine.name });
  return undefined;
}

const ROWS: { id: NavTarget; icon: LucideIcon; label: MessageKey }[] = [
  { id: "plugins", icon: Puzzle, label: "workspace.nav.plugins" },
  { id: "machineSettings", icon: Settings, label: "workspace.nav.machineSettings" },
  { id: "archived", icon: Archive, label: "workspace.nav.archived" },
];

/**
 * Are these rows dead ends right now? (design 2026-09-06 §D6)
 *
 * True in a **local** context that is not connected. Every one of the four needs a connection to
 * answer — Search asks each reachable daemon, the Plugin Store reads a machine's roster, Machine
 * settings reads the machine itself — so with nothing on the other end all four open a page
 * that can say nothing. Offering them there is offering four ways to get lost while the one thing
 * that matters is on the home page behind them.
 *
 * # Why the connection and not the daemon probe
 *
 * The first cut read `useLocalDaemonControls().status`, which is *the app's own probe of a local
 * process* — and that is available only where there is a Tauri host to run `cadre daemon status`.
 * Served from a plain browser against a perfectly healthy daemon the probe never settles, so the
 * rows went inert over a working connection. `plugin-real-daemon.spec.ts` caught it by clicking
 * Plugin Store for five minutes.
 *
 * The connection is the honest signal anyway: it is precisely the thing these pages need, it is
 * true in every build, and it does not ask a second subsystem whether the first one is well.
 *
 * Scoped to the local context on purpose. A relay workspace's pages work whether or not *this* box
 * has an engine, and disabling them over a local daemon would be a refusal with no reason behind it.
 *
 * Exported so it can be tested as the predicate it is, and so a reader can find the one rule rather
 * than a condition inlined in JSX.
 */
export function navBlocked(contextKind: string | undefined, connection: ConnectionState): boolean {
  // Anything short of `connected` — including `reconnecting`, where a page opened now would ask a
  // socket that is not there and report emptiness as an answer.
  return contextKind === "local" && connection !== "connected";
}

export function WorkspaceNav() {
  const t = useT();
  const open = useWorkspaceDialog();
  const dialog = useMachineSettingsDialog();
  const contextKind = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind);
  const connection = useSessionState((s) => s.connection);
  const blocked = navBlocked(contextKind, connection);
  const blockedId = useId();
  const { machine } = useMachineRoster();
  /*
    How many installed packages the registry has something newer for.

    Written by the Plugin Store, which is the only surface that knows *which machine's* roster the
    catalog was compared against -- so the badge appears once the Store has been opened and the
    daily check has run, and never on its own. That is deliberate: a nav row is not a place to
    start network requests from, and nothing in this product installs by itself.
  */
  const updates = useSessionState((s) => s.pluginUpdateCount);

  return (
    <nav aria-label={t("workspace.nav.regionAria")} className="grid gap-0.5 px-2 pb-2">
      <NewChatRow />
      {ROWS.map(({ id, icon: Icon, label }) => {
        const current = isOpen(open, dialog, id, machine);
        // The engine gate first; Machine settings also needs a machine to open.
        const refusal = blocked ? t("workspace.nav.needsEngine") : id === "machineSettings" ? machineSettingsReason(machine, t) : undefined;
        const inert = refusal !== undefined;
        const reasonId = `${blockedId}-${id}`;
        const row = (
          <button
            type="button"
            aria-current={current ? "page" : undefined}
            /*
              `aria-disabled` and a guarded click, not the native `disabled` - the same choice
              `MachineNewChatButton` documents. A disabled button leaves the focus order, which makes
              the `title` explaining *why* reachable only by hover: unavailable to precisely the
              readers who cannot see the greyed ink.
            */
            {...(inert ? { "aria-disabled": true, "aria-describedby": reasonId } : {})}
            className={cn(
              "w-full",
              "flex items-center gap-2 rounded-md px-2 py-1 text-left text-sm",
              inert ? "cursor-default opacity-50" : "hover:bg-accent",
              current && "bg-accent text-accent-foreground",
            )}
            onClick={() => {
              // `aria-disabled` stops nothing on its own.
              if (inert) return;
              toggle(open, dialog, id, machine);
            }}
          >
            <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 truncate">{t(label)}</span>
            {/*
              A count, not a dot: "3" says how much is waiting, and the label a screen reader hears
              says what the number is about -- a bare numeral beside "Plugin Store" reads as nothing
              at all without it.
            */}
            {id === "plugins" && updates > 0 ? (
              <span
                data-testid="plugin-update-badge"
                aria-label={t("workspace.pluginStore.catalogUpdatesAria", { count: updates })}
                className="ml-auto shrink-0 rounded-full bg-accent px-1.5 text-2xs font-medium text-foreground"
              >
                {updates}
              </span>
            ) : null}
          </button>
        );
        // Only an inert row has something to add: the others say what they are in their own text.
        // The reason is the row's description too (`reasonId`), since a tooltip is hover-only.
        return inert ? (
          <Fragment key={id}>
            <Tooltip label={refusal} side="right" anchorClassName="w-full">{row}</Tooltip>
            <span id={reasonId} className="sr-only">{refusal}</span>
          </Fragment>
        ) : <Fragment key={id}>{row}</Fragment>;
      })}
    </nav>
  );
}

/**
 * **Search**, as an icon on the machine switcher's row (owner, 2026-10-28) rather than a nav row.
 *
 * It opens the search dialog with the caret in its box, as the chord does (`useKeybindings`), and
 * names the chord in its tooltip. `run: false` because an empty query is not a search - the dialog
 * comes up ready to type in, not reporting nothing found.
 *
 * Refused under the same engine gate the nav rows take ({@link navBlocked}), reachably and with the
 * reason, for the reason `MachineNewChatButton` gives.
 */
export function SearchButton() {
  const t = useT();
  const contextKind = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind);
  const connection = useSessionState((s) => s.connection);
  const chord = useSessionState((s) => s.keybindings.openSearch);
  const reasonId = useId();
  const reason = navBlocked(contextKind, connection) ? t("workspace.nav.needsEngine") : undefined;
  return (
    <Tooltip label={reason ?? `${t("workspace.page.searchTitle")} (${describeCombo(chord)})`} side="bottom">
      <button
        type="button"
        aria-label={t("workspace.nav.search")}
        data-sidebar-search
        {...(reason !== undefined ? { "aria-disabled": true, "aria-describedby": reasonId } : {})}
        className={cn(
          "flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground",
          reason !== undefined ? "cursor-default opacity-50" : "hover:bg-accent hover:text-foreground",
          FOCUS_RING,
        )}
        onClick={() => {
          // `aria-disabled` stops nothing on its own.
          if (reason !== undefined) return;
          openWorkspacePage("search");
          requestSearch({ query: "", run: false });
        }}
      >
        <Search className="h-4 w-4" aria-hidden />
        {reason !== undefined ? <span id={reasonId} className="sr-only">{reason}</span> : null}
      </button>
    </Tooltip>
  );
}

/**
 * **New chat**, the sidebar's one way to start a chat, at the top of the nav and so above PROJECTS.
 *
 * It replaced the `+` that stood beside the machine switcher. That glyph sat on the switcher's own
 * row, where it read as part of the machine control -- "add a machine" was as fair a guess as
 * "start a chat" -- and it was the third `+` in a sidebar whose other two (PROJECTS, a project
 * heading) each add something different. A worded row says what it does.
 *
 * It starts the chat on **the machine the switcher names**, as the `+` did: `useOpenNewChat` creates
 * that machine's draft or focuses the one it already has, and the folder is left to the composer.
 * The machine is the one thing the row's text does not say, so it is what the tooltip says. A chat
 * *in a project* is still the `+` on that project's heading.
 *
 * Refused, reachably (`aria-disabled` and a reason, for the reason `MachineNewChatButton` gave),
 * where there is no machine to start one on: none in the roster, or a synthetic row the roster does
 * not name. Not gated on the engine like the rows below it -- a draft is local until it is sent, and
 * the composer says so when there is nothing to send it to.
 */
function NewChatRow() {
  const t = useT();
  const { machine } = useMachineRoster();
  const openNewChat = useOpenNewChat();
  const reasonId = useId();
  const reason =
    machine === undefined
      ? t("workspace.nav.newChatNoMachine")
      : !machine.known
        ? t("project.projectActions.newChatUnknown", { machine: machine.name })
        : undefined;
  return (
    <Tooltip
      label={reason ?? (machine === undefined ? t("workspace.nav.newChat") : t("project.projectActions.newChatTitle", { machine: machine.name }))}
      side="right"
      anchorClassName="w-full"
    >
      <button
        type="button"
        /*
          **Named after the machine**, as the `+` it replaced was: "New chat on Studio Workstation".
          The visible "New chat" begins it, so the name still contains what is on screen; and it is
          what keeps a reader -- and a spec -- certain which box the chat will start on, since that
          is the one thing the row's text leaves out.
        */
        aria-label={machine === undefined ? t("workspace.nav.newChat") : t("project.projectActions.newChatAria", { machine: machine.name })}
        {...(reason !== undefined ? { "aria-disabled": true, "aria-describedby": reasonId } : {})}
        className={cn(
          "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm",
          reason !== undefined ? "cursor-default opacity-50" : "hover:bg-accent",
        )}
        onClick={() => {
          // `aria-disabled` stops nothing on its own.
          if (reason !== undefined || machine === undefined) return;
          openNewChat(machine.machineId);
        }}
      >
        <SquarePen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 truncate">{t("workspace.nav.newChat")}</span>
        {/* The reason, for the ear: the tooltip says it to the eye, and only while hovered. */}
        {reason !== undefined ? <span id={reasonId} className="sr-only">{reason}</span> : null}
      </button>
    </Tooltip>
  );
}
