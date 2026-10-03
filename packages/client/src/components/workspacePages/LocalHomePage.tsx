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
 * **Configured and verified are now two different claims**, and the copy keeps them apart. A
 * `reference` means the vendor's own files name an account — *signed in*. A passing `probe` means a
 * real turn against the resolved route completed — *working*. Only the second is evidence, which is
 * why it is the one that unlocks the vendor in the new-chat picker.
 *
 * # The warning, and why it comes back
 *
 * A failed probe **does not block** anything here (provider-probe spec §D6): the steps still gate on
 * *configured*, so a reader whose proxy is down can still add a folder and open a chat. What it does
 * is put a banner on this page naming the vendor and its own error, with a link into Providers and a
 * button to try again.
 *
 * That banner is closable and its dismissal is **`useState`, deliberately not persisted** (§D7). A
 * warning about a machine that cannot run an agent, dismissed once and gone for ever, is a warning
 * that will be dismissed in the first ten seconds and never seen again — so it returns on the next
 * mount and the next launch, for exactly as long as the condition holds.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, Circle, Loader2, X } from "lucide-react";
import type { MachineProvider, NodeRuntimeResolutionMsg, Vendor } from "@cadre/protocol";
import type { MachineNodeSnapshot } from "../../store/controller.js";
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
  agentsToWarnAbout,
  isSetUp,
  setupSteps,
  type AgentStatus,
  type SetupStep,
  type SetupStepId,
} from "../home/setupSteps.js";
import { openMachineSettings, type MachineSettingsSection } from "./route.js";
import { CreateProjectAction, ImportLocalSessions, ImportStatus, useLocalImport } from "./StartActions.js";
import { EXPERIMENTAL_VENDORS } from "../machine/sections.js";
import { PAGE_TITLE, SECTION_LABEL } from "../ui/typography.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";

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
  readFailed: boolean;
  refresh: () => void;
  retry: () => void;
} {
  const controller = useController();
  const [providers, setProviders] = useState<readonly MachineProvider[] | undefined>();
  const [readFailed, setReadFailed] = useState(false);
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

  const read = useCallback((retry = false) => {
    if (machineId === undefined) return;
    if (retry) setReadFailed(false);
    if (inFlight.current) return;
    const mine = ++generation.current;
    inFlight.current = true;
    void controller
      .readMachineProviders(machineId)
      .then((snapshot) => {
        if (generation.current === mine) {
          setProviders(snapshot.providers);
          setReadFailed(false);
        }
      })
      .catch(() => {
        // Keep any known snapshot on a transient failure, but let an initial failure be retried.
        if (generation.current === mine) setReadFailed(true);
      })
      .finally(() => {
        // Unconditionally, and outside the generation guard: this is a latch on *making requests*,
        // so leaving it set for a superseded read would stop every future one.
        inFlight.current = false;
      });
  }, [controller, machineId]);

  useEffect(() => {
    setProviders(undefined);
    setReadFailed(false);
    read();
    return () => {
      generation.current += 1;
    };
  }, [read]);

  return { providers, readFailed, refresh: read, retry: () => read(true) };
}

/**
 * `machine.node.read` for the Node step, and the download that settles it.
 *
 * **The roster row wins over this hook's own snapshot.** The controller writes every
 * `machine.node.result` it hears onto the row — including another window's broadcast after *its*
 * install, or a change made on the Node.js settings page — so the row is the fresher fact whenever
 * there is one. The snapshot is the fallback for the moment between this read's answer and the row
 * catching up, and for a controller that does not write rows at all.
 *
 * Read once per connection rather than polled. Nothing outside CADRE moves the daemon's answer the
 * way a terminal sign-in moves the provider read: a Node installed from a terminal only lands on
 * `PATH` for a daemon started after it, and that restart is a reconnect, which reads again.
 */
function useNodeRuntime(machineId: string | undefined, connected: boolean): {
  resolution: NodeRuntimeResolutionMsg | undefined;
  installing: boolean;
  error: string | undefined;
  readFailed: boolean;
  install: () => void;
  retry: () => void;
} {
  const controller = useController();
  const row = useSessionState((s) => (machineId === undefined ? undefined : s.machines.get(machineId)?.nodeRuntime));
  const [snapshot, setSnapshot] = useState<MachineNodeSnapshot | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [readFailed, setReadFailed] = useState(false);
  /** Bumped by Retry, so the read effect runs again with nothing else having changed. */
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);

  useEffect(() => {
    /*
      **Cleared on every connection edge.** The answer belongs to one connection: a reconnect may be
      a different daemon, or the same one after a Node was installed or removed. Keeping it let
      `row ?? snapshot` resurrect the last connection's resolution — the store clears its row on a
      disconnect, this did not — and mark the step done before the new daemon had said anything.
      Raised by an independent review.

      Its own effect, apart from the read below, because a *re-read* must not clear: the install poll
      re-reads every few seconds, and clearing there flashed "Checking…" between polls.
    */
    setSnapshot(undefined);
    setReadFailed(false);
  }, [connected, machineId]);

  useEffect(() => {
    if (machineId === undefined || !connected) return;
    const mine = ++generation.current;
    void controller
      .readMachineNode(machineId)
      .then((next) => {
        if (generation.current !== mine) return;
        setSnapshot(next);
        setReadFailed(false);
      })
      /*
        **Said, with a retry**, rather than swallowed. The connection can be healthy while this one
        read fails — a timeout, or a daemon older than `machine.node.read` — and a swallowed failure
        left the step on "Checking…" for ever with no control at all. Raised by an independent review.
      */
      .catch(() => {
        if (generation.current === mine) setReadFailed(true);
      });
    return () => {
      generation.current += 1;
    };
  }, [attempt, connected, controller, machineId]);

  /*
    **Another window's download, followed to its end.** The read can arrive with `installing` set, and
    nothing then tells this page the download is over if it *fails*: the controller writes the row
    only from a resolution. So while one is running elsewhere, ask again on an interval, and the
    answer that says it has stopped — succeeded or not — settles the step. Raised by an independent
    review; without it the page said "Downloading Node.js…" for ever.
  */
  const elsewhere = !busy && snapshot?.installing === true;
  useEffect(() => {
    if (!elsewhere) return;
    const timer = setInterval(() => setAttempt((n) => n + 1), NODE_INSTALL_POLL_MS);
    return () => clearInterval(timer);
  }, [elsewhere]);

  const install = useCallback(() => {
    if (machineId === undefined || busy) return;
    setBusy(true);
    setError(undefined);
    void controller
      .installMachineNode(machineId)
      .then(setSnapshot)
      // The daemon's own sentence — a download that failed says why, and paraphrasing it would
      // throw away the one thing a reader behind a proxy needs.
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  }, [busy, controller, machineId]);

  return {
    resolution: row ?? snapshot?.resolution,
    // Another window's download counts: pressing Download beside one already running would start a
    // second the daemon would refuse.
    installing: busy || snapshot?.installing === true,
    error,
    readFailed,
    install,
    retry: () => setAttempt((n) => n + 1),
  };
}

/** How often another window's Node download is re-read until it stops. See `useNodeRuntime`. */
const NODE_INSTALL_POLL_MS = 3_000;

/**
 * `machine.providers.probe`, asked at most once per mount unless somebody presses Retry.
 *
 * # Why the once-per-mount latch is not the daemon's cache
 *
 * The daemon already refuses to spend a turn for inputs it has a verdict for, so a repeated *asked*
 * probe is usually free. What it is not is *instant*: an unforced ask still crosses the wire and
 * still waits for the daemon to finish any turn already running, so an effect that re-fired on every
 * render would queue requests behind a cold `claude` for as long as the page was open. The ref is
 * about this client's request rate; the cache is about the machine's spending. Both are needed.
 *
 * `force` re-arms it, which is what Retry means: *ignore what you think you know*.
 *
 * A failure is swallowed for the reason {@link useProviders} swallows one — a probe that could not be
 * sent is a daemon that is not answering, which the engine row states in its own words, and turning
 * that into a second error message would be two sentences about one fact.
 */
function useProviderProbe(
  machineId: string | undefined,
  /** Re-read afterwards, so the page sees the verdicts this probe filed. */
  refresh: () => void,
): { probe: (options?: { force?: boolean }) => void; probing: boolean } {
  const controller = useController();
  const asked = useRef(false);
  const [probing, setProbing] = useState(false);
  /** Guards a `setProbing(false)` after unmount, and one from a superseded ask. */
  const generation = useRef(0);

  // Re-armed when the machine changes: a different box has different verdicts, and a latch that
  // survived the switch would leave the second machine permanently unasked.
  useEffect(() => {
    asked.current = false;
    return () => {
      generation.current += 1;
    };
  }, [machineId]);

  const probe = useCallback(
    (options?: { force?: boolean }) => {
      const force = options?.force ?? false;
      if (machineId === undefined) return;
      if (asked.current && !force) return;
      asked.current = true;
      const mine = ++generation.current;
      setProbing(true);
      void controller
        .probeMachineProviders(machineId, force ? { force: true } : undefined)
        .catch(() => undefined)
        .finally(() => {
          if (generation.current !== mine) return;
          setProbing(false);
          // The probe's own reply carries the verdicts, but this page reads providers through
          // `useProviders` and that is the copy it renders — so ask it to catch up rather than
          // teaching two hooks to hold the same snapshot.
          refresh();
        });
    },
    [controller, machineId, refresh],
  );

  return { probe, probing };
}

/**
 * **The banner that says this machine cannot be trusted to run an agent yet.**
 *
 * Closable, and it comes back: `dismissed` is state on this component and is not persisted anywhere
 * (spec §D7). Closing it means "not now", never "never".
 *
 * Two shapes under one heading, because the reader's next move is the same either way: nothing is
 * configured at all, or something is configured and a real turn against it failed. The second names
 * each vendor with the vendor's **own** error text.
 */
function AgentWarning({
  broken,
  probing,
  actions,
  onConfigure,
  onRetry,
}: {
  broken: readonly AgentStatus[];
  probing: boolean;
  /**
   * Whether this banner carries its own controls.
   *
   * **False while the checklist is already offering the agent step**, and the first screenshot of
   * this banner is the argument: over a machine with nothing signed in, the banner's `Configure`
   * sat directly above the step's own `Copy` — two primary buttons, four lines apart, for one
   * problem. That is the fork in the road §D5 exists to remove, and it is the same defect the
   * original page had with "Copy" beside "Install Codex".
   *
   * So where the checklist has an answer, the banner is a *statement* and the step keeps the
   * action; on the hub, where there is no step left to carry one, the banner carries both.
   */
  actions: boolean;
  onConfigure?: () => void;
  onRetry: () => void;
}) {
  const t = useT();
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;

  return (
    <div
      role="status"
      data-testid="agent-warning"
      className="flex flex-col gap-2 rounded-md border border-warn/40 bg-warn/10 p-3"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="text-xs font-medium">
            {t(broken.length > 0 ? "workspace.home.warnBrokenTitle" : "workspace.home.warnNoneTitle")}
          </p>
          {broken.length > 0 ? (
            broken.map((agent) => (
              <p key={agent.vendor} className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {t("workspace.home.warnBrokenVendor", {
                  vendor: VENDOR_LABELS[agent.vendor],
                  reason: agent.reason ?? "",
                })}
              </p>
            ))
          ) : (
            <p className="text-xs text-muted-foreground">{t("workspace.home.warnNoneLead")}</p>
          )}
        </div>
        <button
          type="button"
          aria-label={t("workspace.home.warnDismissAria")}
          className={`rounded p-0.5 text-muted-foreground hover:text-foreground ${HIT_TARGET_24} ${FOCUS_RING}`}
          onClick={() => setDismissed(true)}
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      </div>
      {!actions ? null : (
        <div className="flex flex-wrap items-center gap-2 pl-6">
          {onConfigure === undefined ? null : (
            <Button size="sm" onClick={onConfigure}>
              {t("workspace.home.warnConfigure")}
            </Button>
          )}
          {/*
            `force`, because Retry over an unforced probe would be answered from the very cache entry
            the reader is disputing — a button that reports the same failure without having
            re-tested, which is worse than no button.
          */}
          <Button size="sm" variant="ghost" disabled={probing} onClick={onRetry}>
            {t(probing ? "workspace.home.warnTesting" : "workspace.home.warnRetry")}
          </Button>
        </div>
      )}
    </div>
  );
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
  // "Gemini (experimental)" in every sentence below (#752): the row is a report inside prose, so
  // the qualifier goes into the name rather than into a chip that would break the sentence.
  const label = EXPERIMENTAL_VENDORS.has(agent.vendor)
    ? t("workspace.home.experimentalVendor", { vendor: VENDOR_LABELS[agent.vendor] })
    : VENDOR_LABELS[agent.vendor];

  /*
    **Three good-ish states, and the words for them are not interchangeable.**

    `verified` is the only one allowed to say *working*: a turn completed. `configured` says *signed
    in*, which is what a `reference` proves and no more. `probing` says a turn is in flight, and it
    is drawn over whichever verdict is being re-tested rather than replacing it — see
    `AgentStatus.probing`.
  */
  if (agent.probing === true) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {t("workspace.home.agentTesting", { vendor: label })}
      </p>
    );
  }
  if (agent.state === "verified") {
    return (
      <p className="text-xs text-muted-foreground">{t("workspace.home.agentWorking", { vendor: label })}</p>
    );
  }
  if (agent.state === "configured") {
    return (
      <p className="text-xs text-muted-foreground">{t("workspace.home.agentReady", { vendor: label })}</p>
    );
  }
  if (agent.state === "unknown") return null;

  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
        {agent.state === "missing"
          ? t("workspace.home.agentMissing", { vendor: label, reason: agent.reason ?? "" })
          : agent.state === "broken"
            // The vendor's own sentence, verbatim — the same treatment `missing` gives the
            // resolver's. It is the only thing here that says what to fix.
            ? t("workspace.home.agentBroken", { vendor: label, reason: agent.reason ?? "" })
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

/**
 * The machine-settings pages, as links, once there is nothing left to set up.
 *
 * Node.js is one of them now that it is a setup step: the step offers the download, and this is the
 * route back to the page where a reader picks their own Node instead, or changes it later.
 */
const HUB_SECTIONS: { section: MachineSettingsSection; label: MessageKey }[] = [
  { section: "general", label: "machine.settings.general" },
  { section: "providers", label: "machine.settings.providers" },
  { section: "node", label: "machine.settings.node" },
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
  /**
   * "Import all local sessions" (#944), owned here rather than by the button: the import is what
   * finishes the folder step, so it moves the page from the step that drew the button to the hub,
   * and its result has to survive the move. See `useLocalImport`.
   */
  const importer = useLocalImport();

  /*
    **The connection is what "the engine is up" means here**, not the local process probe. A browser
    can drive a real daemon over `ws://` while having no host to run `cadre daemon status` on, so a
    step derived from the probe left a healthy web client parked on "not running" for ever. The probe
    still decides whether a *Start button* is offered, below - that is a question about a process, and
    only a host with one can answer it.
  */
  const connected = useSessionState((s) => s.connection === "connected");
  const { providers, readFailed, refresh, retry } = useProviders(machineId);
  const resolved = agentStatuses(machine, providers);
  // An installed agent may already work; wait for its snapshot before offering another install.
  const toOffer = providers === undefined ? undefined : agentToOffer(resolved);
  const agentReady = resolved.some(
    (entry) => entry.state === "verified" || entry.state === "configured",
  );
  const { broken, noneConfigured } = agentsToWarnAbout(resolved);
  const { probe, probing: probeInFlight } = useProviderProbe(machineId, refresh);
  /*
    **Ask for a verdict once the machine has told us what it can launch**, and never before: the
    daemon's default vendor set is `capabilities`, so probing ahead of the roster would ask about
    nothing. Unforced, so a machine whose verdicts are still valid answers from the daemon's cache
    and spends nothing — which is what lets this, the provider menu and the Providers page all ask on
    mount without billing anyone three times.

    Gated on `connected` for the reason the poll below is: every request would fail against a daemon
    that is not answering, and the engine row already says so.

    **Local only** (§D12 / open-box §D9). This page is only ever shown for a local workspace, so the
    machine whose turn is being spent is the reader's own.
  */
  const capabilities = machine?.capabilities;
  useEffect(() => {
    if (!connected || capabilities === undefined) return;
    probe();
  }, [capabilities, connected, probe]);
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

  const node = useNodeRuntime(machineId, connected);
  const steps = setupSteps({ connected, machine, providers, projectCount, node: node.resolution });
  const byId = new Map<SetupStepId, SetupStep>(steps.map((step) => [step.id, step]));
  const engine = byId.get("engine")!;
  const nodeStep = byId.get("node")!;
  const agent = byId.get("agent")!;
  const folder = byId.get("folder")!;
  const ready = isSetUp(steps);
  /** Whether the import section is on the page; the setup lead mentions it only then. */
  const showImport = !ready && connected && (importer.folders.length > 0 || importer.busy || importer.result !== undefined);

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
          <h2 className={PAGE_TITLE}>
            {t(ready ? "workspace.home.readyTitle" : "workspace.home.setupTitle")}
          </h2>
          <p className="text-xs text-muted-foreground">
            {/* The import clause only where the import is on the page: it is shown only when there is
                something to import (see the section below). */}
            {t(ready ? "workspace.home.readyLead" : showImport ? "workspace.home.setupLeadWithImport" : "workspace.home.setupLead")}
          </p>
        </div>

        {/*
          **Above the steps and above the hub, because it is true of both faces.**

          A machine can be fully set up by this page's own reckoning — engine, agent, folder — and
          still have a Codex whose every turn will fail; that is the whole reason the probe exists,
          and putting the warning inside the checklist would hide it on exactly the machine that has
          finished the checklist.

          Withheld while the engine is down: the provider read cannot have landed, so every vendor is
          `unknown`, and "no provider is configured" over a daemon that has not answered would be an
          accusation built out of silence.
        */}
        {connected && providers !== undefined && (broken.length > 0 || noneConfigured) ? (
          <AgentWarning
            broken={broken}
            probing={probeInFlight}
            // The checklist's agent step, when it is the offered one, already carries the right
            // control — an install page or the sign-in command, chosen per vendor. See `actions`.
            // **And not while Node is outstanding**, whatever the agent step says: behind it, a
            // Configure here sat beside Download Node.js — two primary buttons for one page (§D5).
            // Checking the agent step alone was not enough, because a *broken* agent counts as done
            // and stays done behind Node (an independent review caught that case). Before the Node
            // step, an outstanding earlier step meant the engine was down, where this is withheld.
            actions={agent.state === "done" && nodeStep.state === "done"}
            {...(machineId === undefined
              ? {}
              : {
                  onConfigure: () =>
                    openMachineSettings({
                      machineId,
                      machineName: machine?.name ?? t("workspace.home.thisMachine"),
                      section: "providers",
                    }),
                })}
            onRetry={() => probe({ force: true })}
          />
        ) : null}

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
                /*
                  **The same three states `agentDone` counts**, and the screenshot is why that
                  matters rather than being a detail. Excluding `broken` left the hub of a machine
                  whose only agent had failed its test reading "ready · 2 folders" — a sentence with
                  no subject, because the step it summarises had passed on a vendor this list then
                  refused to name.

                  So it reports what is *set up*, which is what the steps gated on, and the banner
                  directly above it reports what does not work. Two sentences, two facts; one line
                  trying to carry both is what produced the empty one.
                */
                vendors: resolved
                  .filter(
                    (entry) =>
                      entry.state === "verified"
                      || entry.state === "configured"
                      || entry.state === "broken",
                  )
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
              step={nodeStep}
              busy={node.installing}
              title={t("workspace.home.nodeTitle")}
              detail={
                nodeStep.state === "waiting"
                  ? t("workspace.home.nodeWaiting")
                  : nodeStep.state === "done" && node.resolution?.node
                    ? t("workspace.home.nodeDone", { version: node.resolution.node.version })
                    : node.installing
                      ? t("workspace.home.nodeDownloading")
                      : node.resolution === undefined
                        ? t(node.readFailed ? "workspace.home.nodeReadFailed" : "workspace.home.nodeChecking")
                        : t("workspace.home.nodeLead", { major: node.resolution.minimumMajor })
              }
            >
              {nodeStep.state === "ready" && node.resolution === undefined && node.readFailed ? (
                // The agent step's own shape for the same failure: the one control is Retry.
                <Button variant="secondary" size="sm" className="self-start" onClick={node.retry}>
                  {t("connection.daemonUnavailable.retry")}
                </Button>
              ) : null}
              {nodeStep.state === "ready" && node.resolution !== undefined && !node.installing ? (
                <div className="flex flex-col items-start gap-2">
                  {/* The daemon's own words for what it found: a configured path that does not run,
                      or what `PATH` held. Never composed here. */}
                  {node.resolution.configured?.error ?? node.resolution.systemError ? (
                    <p className="text-xs text-muted-foreground">
                      {node.resolution.configured?.error ?? node.resolution.systemError}
                    </p>
                  ) : null}
                  <Button
                    size="sm"
                    aria-label={t("workspace.home.nodeDownloadAria")}
                    onClick={node.install}
                  >
                    {t("workspace.home.nodeDownload", { version: node.resolution.managedVersion })}
                  </Button>
                  {node.error === undefined ? null : (
                    /*
                      **The settings route appears only once the download has failed.** Before that,
                      a second control beside the download is the fork in the road §D5 removes.

                      After it, this *is* a second control, and that is a deliberate exception rather
                      than the rule holding: Download stays because it is the retry (a transient
                      proxy or network failure is the common case), and the route is a quiet link —
                      navigation, not an action on the machine — the same exception the page already
                      makes for App settings. The one *primary* control is still the download. (An
                      earlier version of this comment claimed the rule held here; an independent
                      review pointed out it did not.)
                    */
                    <div className="flex flex-col items-start gap-1">
                      <p role="alert" className="text-xs text-destructive">{node.error}</p>
                      {machineId === undefined ? null : (
                        <button
                          type="button"
                          className={`rounded text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground ${FOCUS_RING}`}
                          onClick={() =>
                            openMachineSettings({
                              machineId,
                              machineName: machine?.name ?? t("workspace.home.thisMachine"),
                              section: "node",
                            })
                          }
                        >
                          {t("workspace.home.nodeChooseOwn")}
                        </button>
                      )}
                    </div>
                  )}
                </div>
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
                <div className="flex flex-col items-start gap-2">
                  <p role={readFailed ? "alert" : "status"} className={`text-xs ${readFailed ? "text-destructive" : "text-muted-foreground"}`}>
                    {t(readFailed ? "workspace.home.agentReadFailed" : "workspace.home.agentChecking")}
                  </p>
                  {readFailed ? (
                    <Button variant="secondary" size="sm" onClick={retry}>
                      {t("connection.daemonUnavailable.retry")}
                    </Button>
                  ) : null}
                </div>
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
                  onClick={() => setAdding(true)}
                >
                  {t("workspace.home.addFolder")}
                </Button>
              ) : null}

            </StepRow>
          </ul>
        )}

        {/*
          **Import, beside the checklist rather than in it** (#944). A local workspace no longer makes
          a project of every folder a session ran in, so a machine with conversations on disk would
          show none of them until this is pressed -- and it needs only the engine, not an agent: the
          conversations are already there to read. Inside the folder step it would wait behind the
          agent step, and the checklist keeps its one live control (§D5). Offered only when there is
          something to import, and kept while an import's result is worth reading.
        */}
        {showImport ? (
          <section className="flex flex-col gap-3 border-t border-divider pt-3">
            <ImportLocalSessions importer={importer} announce={false} />
          </section>
        ) : null}

        {/*
          Projects, in the hub (#944): the two ways a project comes into a local workspace now that
          none is inferred. Create is the sidebar `+`'s own "Add project" dialog, and import is shown
          even when there is nothing to import, so the hub always says where the folders went.
        */}
        {/* The import's announcement, outside both faces: the project an import creates is what
            swaps the checklist for the hub, and a region remounted with its words is not read. */}
        <ImportStatus importer={importer} />

        {ready ? (
          <section
            aria-label={t("workspace.home.projectsHeading")}
            data-testid="home-projects"
            className="flex flex-col gap-3 border-t border-divider pt-3"
          >
            <p className={SECTION_LABEL}>{t("workspace.home.projectsHeading")}</p>
            <CreateProjectAction variant="outline" ariaLabel={t("workspace.home.createProjectAria")} />
            <ImportLocalSessions importer={importer} announce={false} />
          </section>
        ) : null}

        {/*
          **The machine-settings links belong to the hub, and only to the hub.**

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
            <p className={SECTION_LABEL}>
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
