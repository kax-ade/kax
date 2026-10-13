/**
 * What a fresh local install still has to do, as data.
 *
 * # Why a pure function
 *
 * The rule this page exists to keep -- *exactly one thing is clickable* -- is a statement about a
 * list, not about a layout, and it is the part worth testing directly. Everything here is derived
 * from five values the window already holds, so the whole ordering is falsifiable in a table
 * without a daemon, a machine or a render (design 2026-09-06 §7.1).
 *
 * # Nothing new is asked of any machine
 *
 * Each fact is already published (§D8): daemon liveness comes from the probe `useLocalDaemon`
 * already runs, launchability from `daemon.info.result`'s `capabilities` / `unavailable`, credential
 * configuration from `machine.providers.read`'s `reference`, and folders from
 * `project.list.result`.
 *
 * # What each state claims, and what it does not
 *
 * There are now two good states rather than one, and the difference is the whole of the
 * 2026-09-09 provider-probe spec:
 *
 * - **`configured`** is what a `reference` proves: the vendor's own files name an account or an
 *   endpoint. It does *not* say the token behind it still works. A stale OAuth session, a revoked
 *   key and a dead proxy all reach this state and fail at the first turn.
 * - **`verified`** is what a `probe` proves: a real turn against the resolved route completed. Only
 *   this state may be described as *working*.
 *
 * The copy has to keep those apart, because conflating them is the exact defect the probe exists to
 * end. What has **not** changed is what the step gates on: `agentDone` is still satisfied by
 * `configured`, so a failed probe never blocks setup (spec §D6). It produces a warning and it
 * disables the vendor where the choice is actually made — the new-chat picker — and nothing here.
 */

import {
  PROVIDER_IDS,
  providerCan,
  type MachineProvider,
  type NodeRuntimeResolutionMsg,
  type Vendor,
  type VendorUnavailable,
} from "@cadre/protocol";

/** The agents this page reports on, in the order it lists them. */
export const SETUP_VENDORS: readonly Vendor[] = PROVIDER_IDS;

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
const READS_A_REFERENCE = (vendor: Vendor): boolean => providerCan(vendor, "readsSettingsFile");

/**
 * Where a step stands.
 *
 * - `done` — nothing left to do here.
 * - `ready` — outstanding, and actionable **now**. At most one step is ever in this state.
 * - `waiting` — outstanding, and blocked on a step above it. Shown, inert, saying what it waits for.
 */
export type StepState = "done" | "ready" | "waiting";

export type SetupStepId = "engine" | "node" | "agent" | "folder";

/** What one agent's row says, and which of the several very different problems it has. */
export interface AgentStatus {
  vendor: Vendor;
  /**
   * `verified` — a real turn against the resolved route completed. The only state that may be
   * called *working*.
   * `broken` — configured, and a real turn **failed**. {@link reason} carries the vendor's own
   * error text.
   * `configured` — the daemon can launch it and its own files name a credential, and either nothing
   * has verified that yet or this daemon cannot. Was called `ready` before the probe existed.
   * `no-credential` — the binary resolves, nothing is signed in.
   * `missing` — the daemon cannot launch it, with the resolver's own sentence in {@link reason}.
   * `unknown` — the machine has not said yet. Never rendered as a failure.
   */
  state: "verified" | "broken" | "configured" | "no-credential" | "missing" | "unknown";
  /**
   * The daemon's own words: the resolver's sentence for a `missing` vendor, the vendor's own error
   * for a `broken` one. **Never composed here** — a CADRE sentence in this field would throw away
   * the only thing that tells a person what to fix.
   */
  reason?: string;
  /**
   * Is a turn in flight for this vendor right now?
   *
   * Separate from {@link state} rather than a seventh member of it, because it is orthogonal: a
   * vendor being re-tested still has its last verdict, and folding the two would make a **Test**
   * press on a working vendor look momentarily like a regression.
   */
  probing?: boolean;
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
   * The probe answers `cadre daemon status`, and that needs a Tauri host to run it — so a client
   * can be perfectly connected with no way to ask about the *process* (a dev daemon started with
   * `CADRE_REQUIRE_TOKEN=0` and reached from a plain tab, say, or a machine reached over the relay).
   * A step derived from the probe therefore left a healthy web client parked on "the engine is not
   * running" for ever, with no Start button either (the renderer withholds one where there is no
   * host to start anything with). Raised by an independent review.
   *
   * What changed since, without changing this decision: a shipped daemon no longer accepts a web
   * page's own dial at all (#746 — the upgrade's `Origin` allowlist refuses it, and the relay-served
   * build reaches machines through the relay), so this is about a *host-less* client rather than a
   * page driving a local daemon. See DESIGN.md §10.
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
  /**
   * `machine.node.read`'s resolution, or `undefined` while it is in flight.
   *
   * **Node is a requirement now, not a plugin detail.** The Claude driver runs the Agent SDK in a
   * Node host (`packages/claude-host`) and refuses a spawn when no Node resolves, and plugin
   * services always needed one. CADRE does not ship Node: the daemon takes the machine's own, or
   * downloads one into its state directory when asked. So a machine with no acceptable Node cannot
   * start a Claude chat, and this is the step that says so before a spawn does.
   */
  node: NodeRuntimeResolutionMsg | undefined;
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
  const provider = providers?.find((entry) => entry.vendor === vendor);
  const probing = provider?.probe?.state === "probing";
  /*
    **A verdict outranks a reference, in both directions.**

    A `pass` is the strongest thing anything in CADRE can say — a turn completed — so it settles the
    row whatever the files say, including for a vendor CADRE reads no configuration for at all. That
    is the one case where the probe is not merely better evidence but the *only* evidence: gemini
    has no `reference` now or ever (see `READS_A_REFERENCE`), so before this it could be judged on
    launchability alone.

    A `fail` likewise outranks a reference that says the vendor is signed in, because that is
    precisely the state this feature exists to expose: the files name an account and the account
    does not work.
  */
  if (provider?.probe?.state === "pass") {
    return { vendor, state: "verified", ...(probing ? { probing } : {}) };
  }
  if (provider?.probe?.state === "fail") {
    return {
      vendor,
      state: "broken",
      ...(provider.probe.error === undefined ? {} : { reason: provider.probe.error }),
      ...(probing ? { probing } : {}),
    };
  }
  /*
    A vendor CADRE reads nothing for is judged on launchability alone. See `READS_A_REFERENCE`: the
    provider read cannot say anything about gemini, so waiting for it to is waiting for a state that
    does not exist. **Checked after the probe** rather than before it — the reason it used to come
    first was that nothing else could ever answer for such a vendor, and a probe can.
  */
  if (!READS_A_REFERENCE(vendor)) {
    return { vendor, state: "configured", ...(probing ? { probing } : {}) };
  }
  // **After the arms above and before this one**, which is where it was: a machine that has not
  // answered the provider read yet has said nothing about a vendor CADRE *does* read a reference
  // for, and reporting it as signed out would be inventing a fault out of a round trip in flight.
  if (providers === undefined) return { vendor, state: "unknown" };
  return {
    vendor,
    state: hasCredential(provider) ? "configured" : "no-credential",
    ...(probing ? { probing } : {}),
  };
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
 * **Should the page be warning about this machine's agents, and about which of them?**
 *
 * Returns the vendors worth naming, empty when there is nothing to say. Two conditions, because the
 * spec asks for two different warnings under one banner:
 *
 * - **nothing is set up at all** — no vendor is configured, so the list is empty and the caller
 *   renders the "no provider is configured" copy;
 * - **something is configured and provably broken** — one or more vendors have a failed probe, so
 *   they are named with their own error text.
 *
 * A vendor that is `verified` silences neither: a machine with a working Claude and a broken Codex
 * is a machine whose Codex is broken, and the reader picking Codex tomorrow is the person this
 * warning is for. What a `verified` vendor *does* do is make the first condition false.
 *
 * **`missing` is deliberately not in here.** A vendor that is not installed is not a fault, it is an
 * absence — the setup step already offers to install it, and warning about every uninstalled vendor
 * would put a permanent banner on a machine that only ever wanted one agent.
 */
export function agentsToWarnAbout(agents: readonly AgentStatus[]): {
  broken: readonly AgentStatus[];
  noneConfigured: boolean;
} {
  const broken = agents.filter((agent) => agent.state === "broken");
  /*
    **`broken` counts as configured here**, which is not a contradiction: it is configured, and it
    does not work. The two facts get two sentences, and this flag chooses between them — so folding
    a broken vendor into "nothing is configured" would replace the vendor's own error with generic
    copy about signing in, on a machine where somebody already has.
  */
  const configured = agents.some(
    (agent) => agent.state === "verified" || agent.state === "configured" || agent.state === "broken",
  );
  return { broken, noneConfigured: !configured };
}

/**
 * The four steps, in order, with **at most one** `ready`.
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
  /*
    **Done when the daemon would run something**, which is `resolution.node` and nothing weaker. A
    configured path that does not run, or a system Node older than the minimum, both leave it `null`
    with the reason beside it, and both are exactly the machine a Claude spawn would refuse on. An
    unanswered read is not done either: "no answer yet" is not evidence of a working runtime.

    **Before the agent step**, because the agent step's own test turn is a Claude spawn, and that
    needs the runtime this step provides.
  */
  const nodeDone = input.node?.node != null;
  /*
    **Configured satisfies this, verified is not required, and `broken` counts** — spec §D6, and all
    three halves are decisions rather than oversights.

    The step's question is *is an agent set up on this machine*, and a vendor whose credential file
    names an account is set up whatever a turn against it did. Requiring `verified` would park a
    reader on the agent step whenever a probe failed for something they cannot fix from this page —
    a proxy that is down, a rate limit — with a folder they had already added sitting behind it as
    `waiting`, and the hub they were three clicks from unreachable.

    The failure is not swallowed by that: it is named in the warning banner with the vendor's own
    error, and it disables the vendor where the choice is actually made. This page is a checklist,
    not a gate.
  */
  const agentDone = agentStatuses(input.machine, input.providers).some(
    (agent) =>
      agent.state === "verified" || agent.state === "configured" || agent.state === "broken",
  );
  const folderDone = input.projectCount > 0;

  const order: { id: SetupStepId; done: boolean }[] = [
    { id: "engine", done: engineDone },
    { id: "node", done: nodeDone },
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
