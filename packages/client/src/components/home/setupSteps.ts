/**
 * What a fresh local install still has to do, as data.
 *
 * # Why a pure function
 *
 * The rule this page exists to keep -- *exactly one thing is clickable* -- is a statement about a
 * list, not about a layout, and it is the part worth testing directly. Everything here is derived
 * from four values the window already holds, so the whole ordering is falsifiable in a table
 * without a daemon, a machine or a render (design 2026-09-06 §7.1).
 *
 * # Nothing new is asked of any machine
 *
 * Each fact is already published (§D8): daemon liveness comes from the probe `useLocalDaemon`
 * already runs, launchability from `daemon.info.result`'s `capabilities` / `unavailable`, credential
 * configuration from `machine.providers.read`'s `reference`, and folders from
 * `project.list.result`.
 *
 * # What "ready" claims, and what it does not
 *
 * The agent step reports **configured**, never *verified* (§D10). A `reference` says the vendor's
 * own files name an account or an endpoint; it does not say the token behind it still works. A
 * stale OAuth session, a revoked key and a dead proxy all read as ready here and fail at the first
 * turn. Proving otherwise needs a real turn against the resolved route, which is the deferred
 * companion spec (§8) -- so the copy this drives says "signed in", which is what the file says, and
 * never "working", which nothing here has checked.
 */

import type { MachineProvider, Vendor, VendorUnavailable } from "@cadre/protocol";

/** The agents this page reports on, in the order it lists them. */
export const SETUP_VENDORS: readonly Vendor[] = ["claude", "codex", "gemini"];

/**
 * Which vendors CADRE reads any configuration of its own for.
 *
 * The client half of `cadred::providers::ProvidersStore::reads_a_settings_file`, and
 * `ProvidersSection` keeps the same table for the same reason: it is a fact about which files exist
 * rather than about a machine.
 *
 * **It is what stops a gemini-only machine being told for ever that it is not signed in.** CADRE
 * reads no gemini configuration at all, so `reference` is absent there permanently — and running the
 * login command cannot change that, because there is nothing for the next read to find. Treating an
 * absent reference as "not signed in" therefore made an unreachable step: the hub never appeared and
 * the provider poll never stopped. For these vendors the most that can be known is that the daemon
 * can launch it, and that is what the step is allowed to ask for.
 */
const READS_A_REFERENCE: Record<Vendor, boolean> = { claude: true, codex: true, gemini: false };

/**
 * Where a step stands.
 *
 * - `done` — nothing left to do here.
 * - `ready` — outstanding, and actionable **now**. At most one step is ever in this state.
 * - `waiting` — outstanding, and blocked on a step above it. Shown, inert, saying what it waits for.
 */
export type StepState = "done" | "ready" | "waiting";

export type SetupStepId = "engine" | "agent" | "folder";

/** What one agent's row says, and which of the two very different problems it has. */
export interface AgentStatus {
  vendor: Vendor;
  /**
   * `ready` — the daemon can launch it and its own files name a credential.
   * `no-credential` — the binary resolves, nothing is signed in.
   * `missing` — the daemon cannot launch it, with the resolver's own sentence in {@link reason}.
   * `unknown` — the machine has not said yet. Never rendered as a failure.
   */
  state: "ready" | "no-credential" | "missing" | "unknown";
  /** The daemon's own words for a `missing` vendor. Never composed here. */
  reason?: string;
}

export interface SetupStep {
  id: SetupStepId;
  state: StepState;
}

export interface SetupInput {
  /**
   * Is the workspace **connected**? — which is what "the engine is up" means to everything else on
   * this page, and deliberately not the local process probe.
   *
   * The probe answers `cadre daemon status`, and that needs a Tauri host to run it. A browser is
   * perfectly able to dial `ws://127.0.0.1:7878` and drive a real daemon over it while having no way
   * to ask about the *process* — so a step derived from the probe left a healthy web client parked
   * on "the engine is not running" for ever, with no Start button either (the renderer withholds one
   * where there is no host to start anything with). Raised by an independent review.
   *
   * The probe still decides whether a **Start button** is offered; it just does not decide whether
   * the step is satisfied.
   */
  connected: boolean;
  /** The local machine's roster row, or `undefined` before one lands. */
  machine: { capabilities?: readonly Vendor[]; unavailable?: readonly VendorUnavailable[] } | undefined;
  /** `machine.providers.read`'s answer, or `undefined` while it is in flight. */
  providers: readonly MachineProvider[] | undefined;
  /** How many folders this machine has registered. */
  projectCount: number;
}

/**
 * Does this vendor's own installation name an account or an endpoint?
 *
 * `reference.entries` is the read-only card at the top of the Providers page: Claude's
 * `oauthAccount.emailAddress`, Codex's selected provider and base URL. An **empty** entries array is
 * a daemon that looked and found nothing, which is exactly "not signed in"; an absent `reference` is
 * a daemon that does not read a file for this vendor at all (gemini) or one older than the field.
 *
 * The absent case is read as "not signed in" rather than as "unknown", and that is a deliberate
 * asymmetry: this drives a *suggestion*, and offering a sign-in to somebody who is already signed in
 * costs a dismissed row, where withholding it from somebody who is not costs them the feature.
 */
export function hasCredential(provider: MachineProvider | undefined): boolean {
  const entries = provider?.reference?.entries;
  return entries !== undefined && entries.length > 0;
}

/**
 * How the copy talks about a `ready` vendor, and it is **not** "signed in".
 *
 * `reference.entries` is whatever the daemon lifted out of the vendor's own files, and that is not
 * the same fact for each vendor: for Claude it is an OAuth account's email, and for Codex it is the
 * selected provider's name and base URL — which says a provider is configured and says nothing about
 * a credential behind it. One word covering both has to be the weaker one. Raised by an independent
 * review, and it is the same honesty §D10 already demands of "configured, never verified".
 */

/** One agent's row. */
export function agentStatus(
  vendor: Vendor,
  machine: SetupInput["machine"],
  providers: SetupInput["providers"],
): AgentStatus {
  const missing = machine?.unavailable?.find((entry) => entry.vendor === vendor);
  if (missing !== undefined) return { vendor, state: "missing", reason: missing.reason };
  const capabilities = machine?.capabilities;
  // Before the roster row lands there is nothing to report, and a vendor absent from a *present*
  // `capabilities` with no `unavailable` entry is an older daemon that names what it can run and not
  // what it cannot. Neither is evidence of a problem, so neither is drawn as one.
  if (capabilities === undefined) return { vendor, state: "unknown" };
  if (!capabilities.includes(vendor)) return { vendor, state: "unknown" };
  /*
    A vendor CADRE reads nothing for is judged on launchability alone. See `READS_A_REFERENCE`: the
    provider read cannot say anything about gemini, now or ever, so waiting for it to is waiting for
    a state that does not exist. Checked before `providers === undefined`, so a gemini-only machine
    settles without a read having landed at all.
  */
  if (!READS_A_REFERENCE[vendor]) return { vendor, state: "ready" };
  if (providers === undefined) return { vendor, state: "unknown" };
  const provider = providers.find((entry) => entry.vendor === vendor);
  return { vendor, state: hasCredential(provider) ? "ready" : "no-credential" };
}

/** Every agent's row, in {@link SETUP_VENDORS} order. */
export function agentStatuses(
  machine: SetupInput["machine"],
  providers: SetupInput["providers"],
): AgentStatus[] {
  return SETUP_VENDORS.map((vendor) => agentStatus(vendor, machine, providers));
}

/**
 * **Which single agent the page offers to do something about**, or `undefined` when none can be.
 *
 * The one-action rule (§D5) is about the *page*, not about the step, and the agent step is where
 * that bites: three vendors, two of them in different kinds of trouble, is three buttons under one
 * heading. It was two in the first screenshot of this page - "Copy" beside "Install Codex" - which
 * is precisely the fork in the road the principle exists to remove.
 *
 * **A signed-out vendor beats an absent one**, whatever the list order. That is a recommendation
 * rather than a tie-break: signing in is one command against an install, and the step's question is
 * "can this machine run *an* agent" rather than "which agent do you prefer". Within a kind,
 * {@link SETUP_VENDORS} order decides, so the answer is stable rather than dependent on which row
 * the daemon happened to report first.
 *
 * The vendors not chosen are still *listed*, with their state - they are a report, and hiding them
 * would leave a reader who has Codex installed wondering whether CADRE had noticed.
 */
export function agentToOffer(agents: readonly AgentStatus[]): AgentStatus | undefined {
  return (
    agents.find((agent) => agent.state === "no-credential")
    ?? agents.find((agent) => agent.state === "missing")
  );
}

/**
 * The three steps, in order, with **at most one** `ready`.
 *
 * The invariant is produced rather than asserted: the loop hands out `ready` to the first
 * outstanding step and `waiting` to every one after it, so no arrangement of the inputs can put two
 * enabled controls on the page.
 *
 * A step is not `done` merely because nothing contradicts it. The engine has to be *connected*, and
 * the agent step needs one vendor the machine says it can launch and whose configuration CADRE can
 * see (or, for a vendor it reads nothing for, launchability alone). An install with nothing answered
 * yet therefore shows the engine step outstanding, which is the honest reading and the one whose
 * action -- start it -- is harmless if it turns out one was already there.
 */
export function setupSteps(input: SetupInput): SetupStep[] {
  /*
    Each step answers **only its own question**, and the ordering below is what turns three
    independent facts into a sequence. Chaining them instead -- `agentDone && projectCount > 0` --
    reads as tidier and lies: a machine with a folder registered and nothing signed in would report
    the folder outstanding, and the reader would be sent to add a second copy of a folder they
    already have. Nothing needs the chain, because a step behind an outstanding one is `waiting`
    whether it is satisfied or not, and the engine being down empties the other two inputs anyway.
  */
  const engineDone = input.connected;
  const agentDone = agentStatuses(input.machine, input.providers).some((agent) => agent.state === "ready");
  const folderDone = input.projectCount > 0;

  const order: { id: SetupStepId; done: boolean }[] = [
    { id: "engine", done: engineDone },
    { id: "agent", done: agentDone },
    { id: "folder", done: folderDone },
  ];

  let offered = false;
  return order.map(({ id, done }) => {
    if (done) return { id, state: "done" as const };
    if (offered) return { id, state: "waiting" as const };
    offered = true;
    return { id, state: "ready" as const };
  });
}

/** Is this machine set up? True exactly when every step is `done`. */
export function isSetUp(steps: readonly SetupStep[]): boolean {
  return steps.every((step) => step.state === "done");
}
