/**
 * What a local workspace shows when no chat is open (design 2026-09-06 §4).
 *
 * # Why the empty editor became a page
 *
 * It was VS Code's empty-group watermark, and beside it a sidebar line reading *"No projects yet.
 * Open the project menu at the top of the sidebar and choose 'Add project…'."* — prose pointing at a
 * menu, with **nothing clickable in the window that advanced the reader**. Whether an agent was even
 * installed was not asked until a spawn failed.
 *
 * So this page carries the three things a machine needs before it can hold a conversation, and it
 * keeps exactly one of them enabled: the first one that is outstanding (§D5). A step behind that is
 * drawn, greyed, saying what it is waiting for — hiding it would make the list a surprise, and
 * enabling it would put the reader back in a maze.
 *
 * # It does not disappear once setup is done
 *
 * Which is the difference between this and a first-run wizard. A wizard that vanished would leave
 * the watermark behind it, so the reader would be back where they started the second time they
 * closed a chat. Set up, the same page is the hub: New chat, this machine's four settings pages, and
 * one line reporting what is ready.
 *
 * # What it claims about an agent
 *
 * **Configured, never verified** (§D10). A `reference` means the vendor's own files name an account
 * or an endpoint; a stale token behind that name still reads as signed in here and fails at the
 * first turn. The deferred probe spec is what will tell the two apart; until then the copy says
 * "signed in", which is what the file says.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Circle, Loader2 } from "lucide-react";
import type { MachineProvider, Vendor } from "@cadre/protocol";
import { useLocalDaemonControls } from "../../daemon/context.js";
import { canOfferStart } from "../../daemon/status.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { usePlatform } from "../../platform/context.js";
import { useController, useSessionState } from "../../react/context.js";
import { useLocalMachineId } from "../../store/localMachine.js";
import { AddProjectDialog } from "../AddProjectDialog.js";
import { useOpenNewChat } from "../newChat.js";
import { Button } from "../ui/button.js";
import { FOCUS_RING } from "../ui/focus.js";
import {
  agentStatuses,
  agentToOffer,
  isSetUp,
  setupSteps,
  type AgentStatus,
  type SetupStep,
  type SetupStepId,
} from "../home/setupSteps.js";
import { openMachineSettings, type MachineSettingsSection } from "./route.js";

/** Product names, untranslated — the table `ProvidersSection` and `SessionPanel` both keep. */
const VENDOR_LABELS: Record<Vendor, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/**
 * Where each vendor tells you to install it.
 *
 * The vendor's own page, opened in the system browser — CADRE installs nothing, and a button that
 * ran a package manager would be doing something to the machine that the reader did not ask for and
 * could not undo from here. Claude's is the URL this repo already cites.
 */
const INSTALL_URLS: Record<Vendor, string> = {
  claude: "https://docs.claude.com/en/docs/claude-code/setup",
  codex: "https://github.com/openai/codex",
  gemini: "https://github.com/google-gemini/gemini-cli",
};

/**
 * The command that signs each vendor in, **measured against the real CLIs** rather than recalled:
 * `claude auth login` and `codex login` were both read off `--help` on 2026-09-06. Gemini has no
 * login subcommand — it prompts on first run — so the command is the binary.
 *
 * These are handed over rather than run. The vendor owns its own login: it opens a browser, it may
 * ask which account, and it writes a file CADRE is forbidden to touch
 * (`cadre-providers-auth-design`). What this page can do is name the command exactly, put it on the
 * clipboard, and notice when it has worked — which is what the poll below is for.
 */
const LOGIN_COMMANDS: Record<Vendor, string> = {
  claude: "claude auth login",
  codex: "codex login",
  gemini: "gemini",
};

/** How often the provider read is repeated while an agent is outstanding. See {@link useProviders}. */
const PROVIDER_POLL_MS = 5_000;

/**
 * `machine.providers.read`, and a way to ask again.
 *
 * The **repeating** is the caller's decision rather than this hook's, and that is not an arbitrary
 * split: whether another read is worth making depends on `agentStatuses(machine, providers)`, which
 * is derived from the very value this returns. A `poll` argument would have to be computed from a
 * previous render's answer, which is a subtler thing than it looks and easy to get one tick wrong.
 * See the effect in {@link LocalHomePage}.
 *
 * Why re-read at all: the sign-in happens in a terminal this app cannot see, and nothing on the wire
 * announces that a vendor wrote its own credential file. Without it the page would go on saying "not
 * signed in" until it was closed and reopened — so the reader, having done exactly what they were
 * told, would be looking at a page insisting they had not.
 */
function useProviders(machineId: string | undefined): {
  providers: readonly MachineProvider[] | undefined;
  refresh: () => void;
} {
  const controller = useController();
  const [providers, setProviders] = useState<readonly MachineProvider[] | undefined>();
  /** Guards a write from a read that a later one has superseded, and one after unmount. */
  const generation = useRef(0);
  /**
   * Is a read already in the air?
   *
   * Without this the poll **starves itself**, which an independent review caught: every tick bumped
   * `generation`, so a read that takes longer than the interval is superseded by the tick that
   * follows it and its answer is thrown away — for ever, if the daemon is consistently slow. The
   * page would then sit on `undefined` while issuing one more request every five seconds.
   *
   * A ref rather than state: it must be read and written in the same tick, and it must not render.
   */
  const inFlight = useRef(false);

  const read = useCallback(() => {
    if (machineId === undefined || inFlight.current) return;
    const mine = ++generation.current;
    inFlight.current = true;
    void controller
      .readMachineProviders(machineId)
      .then((snapshot) => {
        if (generation.current === mine) setProviders(snapshot.providers);
      })
      .catch(() => {
        /*
          Left as it was, deliberately. A failed read is nearly always a daemon that is not there,
          which the engine step above is already reporting in its own words — and replacing a known
          answer with "unknown" because one poll missed would make the agent rows flicker between
          "signed in" and "not asked yet" for the length of a hiccup.
        */
      })
      .finally(() => {
        // Unconditionally, and outside the generation guard: this is a latch on *making requests*,
        // so leaving it set for a superseded read would stop every future one.
        inFlight.current = false;
      });
  }, [controller, machineId]);

  useEffect(() => {
    setProviders(undefined);
    read();
    return () => {
      generation.current += 1;
    };
  }, [read]);

  return { providers, refresh: read };
}

/** The tick, the spinner or the empty ring at the head of a step row. */
function StepMark({ state, busy }: { state: SetupStep["state"]; busy: boolean }) {
  if (busy) return <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />;
  if (state === "done") return <Check className="h-4 w-4 shrink-0 text-ok" aria-hidden />;
  return (
    <Circle
      className={`h-4 w-4 shrink-0 ${state === "ready" ? "text-foreground" : "text-muted-foreground opacity-40"}`}
      aria-hidden
    />
  );
}

/**
 * One step: a mark, a title, a sentence, and — for the one step that is `ready` — its control.
 *
 * `aria-current="step"` on the offered one, so the single-action rule is legible to a screen reader
 * rather than being a purely visual property of the ink.
 */
function StepRow({
  step,
  title,
  detail,
  busy = false,
  children,
}: {
  step: SetupStep;
  title: string;
  detail: string;
  busy?: boolean;
  children?: ReactNode;
}) {
  return (
    <li
      data-step={step.id}
      data-state={step.state}
      aria-current={step.state === "ready" ? "step" : undefined}
      className="flex gap-3 rounded-md px-2 py-2"
    >
      <span className="pt-0.5">
        <StepMark state={step.state} busy={busy} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex min-w-0 flex-col">
          <span className={`text-sm ${step.state === "waiting" ? "text-muted-foreground" : "font-medium"}`}>
            {title}
          </span>
          <span className="text-xs text-muted-foreground">{detail}</span>
        </div>
        {children}
      </div>
    </li>
  );
}

/**
 * The command, select-all, beside the button that copies it.
 *
 * `select-all` and a monospace box are the same treatment `DaemonUnavailable` gives the daemon URL,
 * for the same reason: a command is a thing a reader takes away, so it has to be selectable by one
 * click even where the clipboard is unavailable — which it is in a plain browser without a secure
 * context, and in every jsdom test.
 */
function CommandRow({ command, label }: { command: string; label: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <code className="select-all rounded-md bg-accent px-2 py-1 font-mono text-xs">{command}</code>
      <Button
        size="sm"
        aria-label={label}
        onClick={() => {
          /*
            The label only moves when something was really copied. A rejection means the browser
            refused; a **missing** API means an insecure origin, and that case has to be checked
            rather than awaited — `Promise.resolve(undefined)` resolves happily, so the optional call
            alone reported success in exactly the case the comment claimed it would not. Raised by an
            independent review.

            Either way nothing is raised: the command is on screen and `select-all`, so a reader whose
            clipboard is unavailable can still take it.
          */
          const write = navigator.clipboard?.writeText;
          if (typeof write !== "function") return;
          void write
            .call(navigator.clipboard, command)
            .then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            })
            .catch(() => undefined);
        }}
      >
        {t(copied ? "workspace.home.copied" : "workspace.home.copy")}
      </Button>
    </div>
  );
}

/**
 * One agent's line under the agent step: what it is, and — for the **one** agent the page has
 * chosen to act on — the thing to do about it. See {@link agentToOffer} for which one that is and
 * why the others are a report rather than a row of alternatives.
 */
function AgentRow({ agent, offered }: { agent: AgentStatus; offered: boolean }) {
  const t = useT();
  const platform = usePlatform();
  const label = VENDOR_LABELS[agent.vendor];

  if (agent.state === "ready") {
    return (
      <p className="text-xs text-muted-foreground">{t("workspace.home.agentReady", { vendor: label })}</p>
    );
  }
  if (agent.state === "unknown") return null;

  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs text-muted-foreground">
        {agent.state === "missing"
          ? t("workspace.home.agentMissing", { vendor: label, reason: agent.reason ?? "" })
          : t("workspace.home.agentSignedOut", { vendor: label })}
      </p>
      {/*
        Only on the one row the page chose. Everywhere else these are a *report* — the engine is
        down, an agent is already ready and this one is a spare, or this is the second vendor in
        trouble — and a live control there would be the fork in the road the whole page exists to
        remove.
      */}
      {!offered ? null : agent.state === "missing" ? (
        <Button
          size="sm"
          className="self-start"
          aria-label={t("workspace.home.installAria", { vendor: label })}
          onClick={() => {
            void Promise.resolve(platform.openExternal(INSTALL_URLS[agent.vendor])).catch(() => undefined);
          }}
        >
          {t("workspace.home.install", { vendor: label })}
        </Button>
      ) : (
        <CommandRow
          command={LOGIN_COMMANDS[agent.vendor]}
          label={t("workspace.home.copyCommandAria", { vendor: label })}
        />
      )}
    </div>
  );
}

/** The four machine-settings pages, as links, once there is nothing left to set up. */
const HUB_SECTIONS: { section: MachineSettingsSection; label: MessageKey }[] = [
  { section: "general", label: "machine.settings.general" },
  { section: "providers", label: "machine.settings.providers" },
  { section: "permissions", label: "machine.settings.permissions" },
  { section: "view", label: "machine.settings.view" },
];

export function LocalHomePage({
  onOpenSettings,
}: {
  /** The app's own settings, where the daemon URL and the display name are. */
  onOpenSettings?: (section: "connection") => void;
}) {
  const t = useT();
  const daemon = useLocalDaemonControls();
  const machineId = useLocalMachineId();
  const machine = useSessionState((s) => (machineId === undefined ? undefined : s.machines.get(machineId)));
  const projectCount = useSessionState((s) => s.projects.size);
  const openNewChat = useOpenNewChat();
  const [adding, setAdding] = useState(false);

  /*
    **The connection is what "the engine is up" means here**, not the local process probe. A browser
    can drive a real daemon over `ws://` while having no host to run `cadre daemon status` on, so a
    step derived from the probe left a healthy web client parked on "not running" for ever. The probe
    still decides whether a *Start button* is offered, below - that is a question about a process, and
    only a host with one can answer it.
  */
  const connected = useSessionState((s) => s.connection === "connected");
  const { providers, refresh } = useProviders(machineId);
  const resolved = agentStatuses(machine, providers);
  const toOffer = agentToOffer(resolved);
  const agentReady = resolved.some((entry) => entry.state === "ready");
  /*
    Ask again while it can still change the answer, and stop the moment it cannot.

    Off once an agent is ready, so a set-up machine reads once on mount and never again. Off while
    disconnected too, because every read would fail against a daemon that is not answering and the
    engine row above is already reporting that.
  */
  useEffect(() => {
    if (!connected || agentReady) return;
    const timer = setInterval(refresh, PROVIDER_POLL_MS);
    return () => clearInterval(timer);
  }, [agentReady, connected, refresh]);

  const steps = setupSteps({ connected, machine, providers, projectCount });
  const byId = new Map<SetupStepId, SetupStep>(steps.map((step) => [step.id, step]));
  const engine = byId.get("engine")!;
  const agent = byId.get("agent")!;
  const folder = byId.get("folder")!;
  const ready = isSetUp(steps);

  const daemonState = daemon.status?.state ?? null;
  const starting = daemon.busy === "start" || daemon.busy === "restart" || daemonState === "starting";
  /*
    **Start is offered on exactly the states `DaemonActions` offers it on** — `canOfferStart`, the
    same predicate, rather than "the engine step is outstanding".

    They are not the same set, and an independent review was right that the difference is reachable:
    a probe still in flight (`null`), a `failed` start, and a port held by a stranger all leave the
    step outstanding, and offering Start on any of them would either race the probe that was about
    to find a daemon or press a button the daemon controls deliberately refuse. Those states are the
    failure panel's business, and it is on screen for all of them.
  */
  const canStart = daemon.available && !starting && canOfferStart(daemon.status);
  /** Nothing has answered yet — said, rather than drawn as a stopped engine with no button. */
  const probing = daemon.available && daemon.status === null;

  return (
    <div className="scrollbar-monaco h-full overflow-y-auto">
      <div className="mx-auto flex max-w-xl flex-col gap-4 p-6">
        <div className="flex flex-col gap-1">
          <h2 className="font-display text-lg font-semibold tracking-tight">
            {t(ready ? "workspace.home.readyTitle" : "workspace.home.setupTitle")}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t(ready ? "workspace.home.readyLead" : "workspace.home.setupLead")}
          </p>
        </div>

        {ready ? (
          <div className="flex flex-col gap-4">
            {/* The one primary action of a machine that is set up, and the reason the hub is not
                just a list of settings links. */}
            <Button
              className="self-start"
              aria-label={t("workspace.home.newChatAria")}
              onClick={() => {
                if (machineId !== undefined) openNewChat(machineId);
              }}
            >
              {t("workspace.home.newChat")}
            </Button>
            <p className="text-xs text-muted-foreground">
              {t("workspace.home.summary", {
                // A joined list, not a repeated key: which agents are ready is one fact, and a
                // translator reordering the sentence must be able to move it as one.
                vendors: resolved
                  .filter((entry) => entry.state === "ready")
                  .map((entry) => VENDOR_LABELS[entry.vendor])
                  .join(", "),
                count: projectCount,
              })}
            </p>
          </div>
        ) : (
          <ul className="flex flex-col">
            <StepRow
              step={engine}
              busy={starting}
              title={t("workspace.home.engineTitle")}
              detail={
                starting
                  ? t("workspace.home.engineStarting")
                  : engine.state === "done"
                    ? t("workspace.home.engineRunning")
                    : probing
                      ? t("workspace.home.engineChecking")
                      : canStart
                        ? t("workspace.home.engineStopped")
                        // Not startable and not running: a port held by a stranger, a refused start,
                        // or a build with no host to start anything on. The failure panel carries the
                        // engine's own words for all of them, so this points there rather than
                        // paraphrasing a diagnosis it does not have.
                        : t("workspace.home.engineBlocked")
              }
            >
              {canStart ? (
                <Button
                  size="sm"
                  className="self-start"
                  aria-label={t("workspace.home.startEngineAria")}
                  onClick={daemon.start}
                >
                  {t("workspace.home.startEngine")}
                </Button>
              ) : null}
            </StepRow>

            <StepRow
              step={agent}
              title={t("workspace.home.agentTitle")}
              detail={
                agent.state === "waiting"
                  ? t("workspace.home.agentWaiting")
                  : agent.state === "done"
                    ? t("workspace.home.agentDone")
                    : t("workspace.home.agentLead")
              }
            >
              {agent.state === "done" ? null : agent.state === "ready" && toOffer === undefined ? (
                /*
                  **Offered, and nothing to offer.** Every vendor is `unknown`: the roster row has not
                  landed, or a daemon older than `unavailable` names neither a capability nor a
                  reason. `AgentRow` draws nothing for `unknown` — rightly, an accusation built out of
                  silence is worse than none — so without this the page had a step marked current and
                  a blank space under it. An independent review caught it; the honest answer is to say
                  what is being waited for.
                */
                <p role="status" className="text-xs text-muted-foreground">
                  {t("workspace.home.agentChecking")}
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {resolved.map((entry) => (
                    <AgentRow
                      key={entry.vendor}
                      agent={entry}
                      // One row carries the control, and only while this step is the offered one.
                      offered={agent.state === "ready" && entry.vendor === toOffer?.vendor}
                    />
                  ))}
                </div>
              )}
            </StepRow>

            <StepRow
              step={folder}
              title={t("workspace.home.folderTitle")}
              detail={
                folder.state === "waiting"
                  ? t("workspace.home.folderWaiting")
                  : folder.state === "done"
                    ? t("workspace.home.folderDone", { count: projectCount })
                    : t("workspace.home.folderLead")
              }
            >
              {folder.state === "ready" ? (
                <Button
                  size="sm"
                  className="self-start"
                  aria-label={t("workspace.home.addFolderAria")}
                  onClick={() => setAdding(true)}
                >
                  {t("workspace.home.addFolder")}
                </Button>
              ) : null}
            </StepRow>
          </ul>
        )}

        {/*
          **The four machine-settings links belong to the hub, and only to the hub.**

          They were on both faces, on the argument that a link navigates rather than changes anything
          and so is not a "second action". An independent review was right to call that a violation:
          an engine-down page carried "Start the engine" plus five underlined links, which is the fork
          in the road §D5 exists to remove — and the screenshot showed it.

          The argument was also wrong on its own terms. All four of those pages read the *machine*, so
          with no engine they open onto nothing; the one link that is useful in that state is the app's
          own settings, where the daemon URL is. So that one stays throughout — the same exception the
          sidebar's gear is kept live for (§D6) — and the machine's own pages appear once there is a
          machine to configure.
        */}
        {machineId === undefined || !ready ? null : (
          <nav aria-label={t("workspace.home.linksAria")} className="flex flex-col gap-1 border-t border-divider pt-3">
            <p className="text-[10px] uppercase tracking-wide text-muted-foreground">
              {t("workspace.home.linksHeading")}
            </p>
            <div className="flex flex-wrap gap-x-3 gap-y-1">
              {HUB_SECTIONS.map(({ section, label }) => (
                <button
                  key={section}
                  type="button"
                  className={`rounded text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground ${FOCUS_RING}`}
                  onClick={() =>
                    openMachineSettings({
                      machineId,
                      machineName: machine?.name ?? t("workspace.home.thisMachine"),
                      section,
                    })
                  }
                >
                  {t(label)}
                </button>
              ))}
            </div>
          </nav>
        )}

        {/*
          The one route out that is useful in every state, including the one where the engine will
          not start: Settings › Connection is where the daemon URL is edited. Rendered apart from the
          block above so it survives the `ready` gate, and drawn as one quiet link rather than a
          button so it does not read as the step's action.
        */}
        {onOpenSettings === undefined ? null : (
          <button
            type="button"
            className={`self-start rounded text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground ${FOCUS_RING}`}
            onClick={() => onOpenSettings("connection")}
          >
            {t("workspace.home.appSettings")}
          </button>
        )}
      </div>

      {adding ? <AddProjectDialog target={{ kind: "local" }} onClose={() => setAdding(false)} /> : null}
    </div>
  );
}
