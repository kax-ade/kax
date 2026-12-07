import {
  PLUGIN_CONTRIBUTION_KINDS,
  PROTOCOL_VERSION,
  type BinaryFrameHeaderMsg,
  type ClientCommandMsg,
  type DaemonEventMsg,
} from "@cadre/protocol";
import type { BinaryFrameMessage } from "./host.js";
import {
  RelayCredentialRefusedError,
  RelayCredentials,
  RelayTransportClient,
  relayAuthenticate,
  type RelayIdentity,
  type RelayTransportClientOptions,
} from "./relay-client.js";
import { canReceiveBinaryFrames } from "./session-transport.js";
import type { SessionTransport, TransportCloseInfo, TransportInfo } from "./session-transport.js";

export interface MultiMachineTransportOptions {
  relayUrl: string;
  identity: RelayIdentity;
  peerFactory?: RelayTransportClientOptions["peerFactory"];
  relayOnly?: boolean;
  fetchImpl?: RelayTransportClientOptions["fetchImpl"];
  socketFactory?: RelayTransportClientOptions["socketFactory"];
  dataPathRetry?: RelayTransportClientOptions["dataPathRetry"];
  log?: RelayTransportClientOptions["log"];
  /**
   * Forwarded to every pooled client, and the reason it carries `machineId`: over a fan-out the
   * same refusal can come from any of several machines, and "which one" is the whole of the message.
   */
  onKeyAccessFailure?: RelayTransportClientOptions["onKeyAccessFailure"];
  onKeyAccessRestored?: RelayTransportClientOptions["onKeyAccessRestored"];
  /** Handed to every machine's client. See `RelayTransportClientOptions.machineKeyPins` (#876). */
  machineKeyPins?: RelayTransportClientOptions["machineKeyPins"];
  onMachineKeyChanged?: RelayTransportClientOptions["onMachineKeyChanged"];
  /**
   * Per-machine override for `RelayTransportClientOptions.allowRelayKey` (#981). Return `false` for
   * machines in a `private` (or downgrade-pinned) workspace.
   */
  allowRelayKey?: boolean | ((machineId: string) => boolean);
  clientHello?: {
    userId: string;
    name: string;
    protocolVersion?: string;
    supportedContributionKinds?: readonly string[];
  };
  /**
   * Build the client for one machine, or return `undefined` to take the relay default.
   *
   * The `undefined` arm is what lets a caller override **one** member: the client's offline mode
   * dials the machine the user is sitting at over its loopback daemon socket while every other
   * member stays a `RelayTransportClient`. A factory obliged to answer for every machine would have
   * to build relay clients itself, duplicating {@link MultiMachineTransport.createClient}'s option
   * plumbing and drifting from it the next time an option is added there.
   *
   * Note that `undefined` is *not* "skip this machine" — {@link MultiMachineTransport.addMachine}
   * has no such outcome, and a caller that does not want a machine dialled must not ask.
   */
  clientFactory?: (machineId: string) => SessionTransport | undefined;
  scopedLoopback?: (machineId: string) => boolean;
  /** Shared token cache across registry, org tree, and pooled machine dials (saves 2 RTTs on cold connect). */
  credentials?: RelayCredentials;
  /** Redial policy for a machine whose dial failed. Test hook; see {@link DIAL_BASE_MS}. */
  dialBackoff?: { baseMs?: number; maxMs?: number };
  /** The clock the backoff window is measured against. Test hook. */
  now?: () => number;
}

/**
 * Doubling from a second, capped at half a minute - the same shape (and the same reasoning) as the
 * client's own redial in `store/controller.ts`.
 *
 * The cap rather than an attempt limit is what makes this bounded: a machine that is unreachable
 * because its daemon is restarting should be picked up again without anyone pressing anything, and
 * one dial per 30 s is not a loop. Giving up permanently would trade this defect for its mirror
 * image - a machine that is online everywhere except in this client, forever.
 */
export const DIAL_BASE_MS = 1_000;
export const DIAL_MAX_MS = 30_000;

/** Why a machine is not in the pool, and when it is worth trying again. */
export interface MachineDialFailure {
  machineId: string;
  /** Consecutive failed dials. Resets to zero the moment one succeeds. */
  attempts: number;
  /** What the last dial said. */
  reason: string;
  /** Epoch ms; {@link MultiMachineTransport.addMachine} declines to dial before this. */
  retryAfter: number;
  /**
   * True when the failure is permanent for this pool's credentials (device revoked or account
   * suspended, #203 §F). Retrying cannot change the relay's answer, so `addMachine` will not dial
   * again and callers must not schedule a backoff retry timer.
   */
  final?: boolean;
}

/**
 * A machine's dial state changed.
 *
 * An absent `failure` means **nothing is being held against this machine** - which is not the same
 * as "it is in the pool": `removeMachine` and `close` clear the record for a machine that is
 * deliberately gone, and they emit exactly this shape. Ask {@link MultiMachineTransport.connectedMachines}
 * for membership; this event answers only "is there a dial failure to report".
 */
export interface MachineDialChange {
  machineId: string;
  failure?: MachineDialFailure;
}

/**
 * One pooled send, with "there is no such member" folded into the same answer as "it refused".
 *
 * `void` is what a transport with no opinion returns (see {@link SessionTransport.send}), so the
 * test is against `false` and not against falsiness - `undefined` from a client that has not been
 * taught to answer must keep meaning "as far as anyone here knows, it went".
 */
function route(client: SessionTransport | undefined, command: ClientCommandMsg): boolean {
  return client ? client.send(command) !== false : false;
}

/**
 * Every command this pool routes **by session** — the domain of `send`'s `default:` arm, named as a
 * type so that arm can assert its membership instead of assuming it.
 *
 * Structural on purpose: membership is "carries a top-level `sessionId`", not a hand-kept list of
 * `type` literals that the next command family would be added to by whoever remembered. A command
 * addressed some other way — by `machineId` (`fs.*`, `machine.*`, `session.search`), by a binary
 * header, or by a nested `context` (`plugin.call`) — is not a member, so naming it in an arm above
 * is not optional. See {@link MultiMachineTransport.send}.
 */
export type SessionScopedCommand = Extract<ClientCommandMsg, { sessionId: string }>;

/**
 * A command every member gets, answered true when **any** of them took it.
 *
 * Not "all": these are the pool-wide reads and the hello, and one machine sitting behind a refused
 * key must not make a `session.list` that six others answered look like it never happened. An empty
 * pool is false, which is the case a caller can actually act on.
 */
function broadcast(clients: Iterable<SessionTransport>, command: ClientCommandMsg): boolean {
  let any = false;
  for (const client of clients) if (client.send(command) !== false) any = true;
  return any;
}

export class MultiMachineTransport implements SessionTransport {
  private readonly clients = new Map<string, SessionTransport>();
  private readonly unsubscribers = new Map<string, () => void>();
  /**
   * Members whose dial has actually resolved, as opposed to merely started.
   *
   * `clients` gains an entry the instant {@link addMachine} begins dialling, so that a second call
   * for the same machine while the first is still in flight has something to check against without
   * a second connection racing the first. That makes `clients` (and so {@link connectedMachines})
   * answer "is this machine's slot claimed", not "can a command reach it right now" - two different
   * questions a retry-in-flight machine answers differently. This set is the second answer: it gains
   * the id only once `client.connect()` has resolved for the client currently holding that slot, and
   * loses it wherever `clients` loses the same id (dial failure, an unexpected close, `removeMachine`,
   * `close`) - so it is always a subset of `clients`, never the reverse.
   */
  private readonly ready = new Set<string>();
  private readonly sessionMachine = new Map<string, string>();
  private readonly projectMachine = new Map<string, string>();
  private readonly worktreeOwner = new Map<string, { machineId: string; projectId: string }>();
  private readonly handlers = new Set<(event: DaemonEventMsg) => void>();
  /** {@link onMachineEvent}'s subscribers, which get the source machine beside the event. */
  private readonly machineHandlers = new Set<(machineId: string, event: DaemonEventMsg) => void>();
  private readonly binaryHandlers = new Set<(frame: BinaryFrameMessage) => void>();
  private readonly closeHandlers = new Set<(info: TransportCloseInfo) => void>();
  private readonly reconnectHandlers = new Set<() => void>();
  /** A notification stays delivered until a machine successfully joins the pool. */
  private outageAnnounced = false;
  /** Set by {@link close}: from then on an emptying pool is our own doing, not news. */
  private closed = false;
  /** Machines whose last dial failed, and the window before the next one. See {@link addMachine}. */
  private readonly failures = new Map<string, MachineDialFailure>();
  /** Set once any dial fails with {@link RelayCredentialRefusedError}: the pool's identity is dead (#203 §F). */
  private credentialRefused?: RelayCredentialRefusedError;
  private readonly dialHandlers = new Set<(change: MachineDialChange) => void>();

  private readonly credentials: RelayCredentials;

  constructor(private readonly options: MultiMachineTransportOptions) {
    const { relayUrl, identity, fetchImpl } = options;
    this.credentials = options.credentials ?? new RelayCredentials(
      () => relayAuthenticate(relayUrl, identity.publicKey, identity.secretKey, fetchImpl),
    );
  }

  async connect(): Promise<void> {
    // Machines are connected dynamically by addMachine().
  }

  /**
   * Dial a machine into the pool.
   *
   * **A failed dial resolves rather than rejecting, and that is deliberate**: every caller fires and
   * forgets (the fan-out reconciler runs off a store subscription), so a rejection would be an
   * unhandled one in the one place it could not be reported from. The signal is state instead -
   * {@link machineDialFailure} and {@link onMachineDialChange} - which is also what a caller needs
   * in order to stop drawing the machine as reachable.
   *
   * **A machine in its backoff window is not dialled at all.** Without that this method is a hot
   * loop by construction: the reconciler runs on *every* store update, which includes every
   * transcript line, so an unreachable-but-registry-online machine used to get a fresh HTTP
   * challenge plus verify plus connection attempt for as long as an agent kept talking.
   */
  async addMachine(machineId: string): Promise<void> {
    // A closed pool stays closed. Without this a caller still holding a reference - the fan-out
    // reconciler runs off a store subscription - could repopulate a transport nobody is reading.
    if (this.closed || this.clients.has(machineId)) return;
    const held = this.failures.get(machineId);
    if (held && (held.final || this.clock() < held.retryAfter)) return;
    // Once the relay has permanently refused this pool's credential (revoked device or suspended
    // account), skip hitting the network for every remaining machine in the pool (#203 §F).
    if (this.credentialRefused) {
      this.recordDialFailure(machineId, this.credentialRefused);
      this.announceCloseIfEmpty(`no machine in the pool could be reached (last: "${machineId}")`);
      return;
    }
    /**
     * Building the client and subscribing to it are inside the guard too.
     *
     * Both can throw - `subscribe` says so explicitly, and a `clientFactory` is a caller's code -
     * and a throw here used to leave `addMachine` **rejecting**, with no failure recorded. That is
     * both halves of this defect back again: an unhandled rejection at a `void`ed call site, and a
     * machine with no window, re-attempted on the next store update.
     */
    let client: SessionTransport | undefined;
    let unsubscribe: () => void;
    try {
      client = this.createClient(machineId);
      unsubscribe = this.subscribe(machineId, client);
    } catch (err) {
      this.recordDialFailure(machineId, err);
      this.announceCloseIfEmpty(`no machine in the pool could be reached (last: "${machineId}")`);
      if (client) await this.closeClient(client);
      return;
    }
    this.clients.set(machineId, client);
    this.unsubscribers.set(machineId, unsubscribe);
    try {
      await client.connect();
      if (this.clients.get(machineId) !== client) {
        unsubscribe();
        await this.closeClient(client);
        return;
      }
      const hello = this.options.clientHello ?? {
        userId: this.options.identity.userId,
        name: this.options.identity.userId,
      };
      client.send({
        type: "client.hello",
        userId: hello.userId,
        name: hello.name,
        protocolVersion: hello.protocolVersion ?? PROTOCOL_VERSION,
        supportedContributionKinds: hello.supportedContributionKinds
          ? [...hello.supportedContributionKinds]
          : [...PLUGIN_CONTRIBUTION_KINDS],
      });
      // `project.list` is pure in-memory (<1 ms on the daemon) whereas `session.list` refreshes
      // liveness; sending `project.list` first lets projects render immediately even on older
      // forwarders that serialize inbound frames.
      client.send({ type: "project.list" });
      client.send({ type: "session.list" });
      if (this.clients.get(machineId) !== client) return;
      this.ready.add(machineId);
      this.outageAnnounced = false;
      this.clearDialFailure(machineId);
    } catch (err) {
      // Whether this dial still speaks for the machine. `connect()` is several round trips long, and
      // `removeMachine` or `close` can land inside it - after which this failure is nobody's news:
      // recording it would mark a machine the caller deliberately dropped as unreachable, and on a
      // closed pool it would repopulate state `close` had just cleared.
      const current = this.clients.get(machineId) === client;
      if (current) {
        this.clients.delete(machineId);
        if (this.unsubscribers.get(machineId) === unsubscribe) this.unsubscribers.delete(machineId);
        this.ready.delete(machineId);
        this.pruneMachineSessions(machineId);
      }
      unsubscribe();
      await this.closeClient(client);
      if (!current || this.closed) return;
      this.recordDialFailure(machineId, err);
      // Every member this pool ever had has now failed or gone. `connect()` resolved the moment it
      // was called, so without this the engine reports a healthy fan-out that can reach nothing.
      this.announceCloseIfEmpty(`no machine in the pool could be reached (last: "${machineId}")`);
    }
  }

  /** Why this machine is not in the pool, or undefined when nothing is wrong with it. */
  machineDialFailure(machineId: string): MachineDialFailure | undefined {
    return this.failures.get(machineId);
  }

  /** Every machine the pool currently cannot reach. */
  machineDialFailures(): MachineDialFailure[] {
    return [...this.failures.values()];
  }

  /**
   * A machine became unreachable, or reachable again.
   *
   * The one signal a caller can drive a UI and a retry timer from: a row that says "online" for a
   * machine whose commands are being dropped is worse than an offline one, and a backoff window
   * nobody schedules against is only retried by whatever store traffic happens to arrive next.
   */
  onMachineDialChange(handler: (change: MachineDialChange) => void): () => void {
    this.dialHandlers.add(handler);
    return () => this.dialHandlers.delete(handler);
  }

  removeMachine(machineId: string): void {
    const client = this.clients.get(machineId);
    this.clients.delete(machineId);
    this.ready.delete(machineId);
    this.unsubscribers.get(machineId)?.();
    this.unsubscribers.delete(machineId);
    this.pruneMachineSessions(machineId);
    // Asked for, so there is nothing wrong with the machine any more. Keeping the record would hold
    // a machine that went offline and came back in a backoff window it did not earn.
    this.clearDialFailure(machineId);
    if (client) void this.closeClient(client);
  }

  connectedMachines(): string[] {
    return [...this.clients.keys()];
  }

  /**
   * Whether a command sent to `machineId` right now has an actually-connected client behind it, as
   * opposed to a slot in {@link connectedMachines} still waiting on its first (or a retried) dial.
   * See {@link ready} for why the two differ.
   */
  machineReady(machineId: string): boolean {
    return this.ready.has(machineId);
  }

  listMachineSessions(machineId: string): boolean {
    return route(this.clients.get(machineId), { type: "session.list" });
  }

  transportInfo(): TransportInfo {
    const relayOnly = this.options.relayOnly ? true : undefined;
    const infos = [...this.clients.values()]
      .map((client) => client.transportInfo?.())
      .filter((info): info is TransportInfo => info !== undefined);

    return {
      mode: infos.length > 0 && infos.every((info) => info.mode === "direct") ? "direct"
        : infos.length > 0 && infos.every((info) => info.mode !== "relay") ? "p2p" : "relay",
      relayOnly,
    };
  }

  /**
   * Route one command, and say whether it went.
   *
   * `false` for a command with nowhere to go - an unknown or just-removed machine, a session whose
   * owner the pool does not know, or one of the local-only families dropped below - and for a
   * pooled client that refused it. See {@link SessionTransport.send}: a caller carrying something
   * the user typed has to be able to tell.
   */
  send(command: ClientCommandMsg): boolean {
    switch (command.type) {
      case "session.spawn":
      // "Branch in new chat" (#1027): the branch goes to the machine the new session runs on, the
      // export to the machine the source is on — both named, neither the session's own machine in
      // general, which is why neither may fall to the session-scoped default below.
      case "session.branch":
      case "session.branchExport":
      case "session.rewind":
        return route(this.clients.get(command.machineId), command);
      case "client.hello":
      case "session.list":
        return broadcast(this.clients.values(), command);
      case "project.add":
      case "project.inspect":
      // Addressed, never broadcast, and the write is the reason: it replaces one machine's custom
      // model ids, so sending it to every client in the pool would configure every machine with the
      // list meant for one. The read is addressed for the symmetric reason — a result carries no
      // machine id, so a broadcast would return several answers a caller could not attribute.
      case "machine.models.read":
      case "machine.models.write":
      // And the refresh, where broadcasting would be the worst of the three: it starts a vendor
      // process, so asking every machine in the pool would launch a `claude` on each of them to
      // answer a question about one. Addressed for that reason first and the attribution one second.
      case "machine.models.refresh":
      // The Providers pair, for exactly the same two reasons: a broadcast write would configure
      // every machine in the pool with one machine's credentials, and a broadcast read would
      // return several answers a caller could not attribute.
      case "machine.providers.read":
      case "machine.providers.write":
      // The machine-name pair, for the same two reasons and with a sharper edge on the first: a
      // broadcast write would give **every** machine in the pool the one name meant for one of
      // them, and since a name is what a person picks a machine out of a list by, the result would
      // be a fleet nobody can address.
      case "machine.name.read":
      case "machine.name.write":
      // The import page's folder check (#1382): the paths are one machine's, and a broadcast would
      // ask every machine in the pool about folders on another's disk.
      case "project.vetFolders":
      // The environment check and its fixes (#1380): one machine's files and network, never the pool's.
      case "machine.environment.check":
      case "machine.environment.fix":
      case "machine.environment.undo":
      // And discovery, where broadcasting would be worse than either: it would make **every**
      // machine in the pool spend its own credential on an outbound request nobody asked it for.
      // Addressed, for that reason before the attribution one.
      case "machine.providers.discover":
      // The probe, and here the cost of a broadcast is the highest on this list: it does not send a
      // request, it **starts a vendor agent and spends a turn** — so one press of Test would bill
      // the reader once per machine in the pool, on machines nobody was looking at. Addressed for
      // that reason first, and for the attribution one second: the verdict rides
      // `machine.providers.read`'s frame, which carries no machine id.
      case "machine.providers.probe":
      // Which program a machine launches is that machine's setting: broadcast, one Save would point
      // every machine in the pool at a path that exists on only one of them.
      case "machine.providers.executable.write":
      // Progress summaries are paid for by the machine that runs the subagent (#1034).
      case "machine.providers.progressSummaries.write":
      // The plugin system, for the same two reasons and one more: a plugin is turned on **for a
      // machine**, a plugin's settings are that machine's, and the Node runtime a service runs on
      // is the one on the daemon's own box. Broadcasting a `setEnabled` would install a plugin on
      // every machine in the pool; broadcasting a `machine.node.install` would download a runtime
      // onto each of them. The daemon applies the caller's share role to every one of these.
      case "machine.plugins.read":
      case "machine.plugins.setEnabled":
      case "machine.plugins.config.read":
      case "machine.plugins.config.write":
      // A package file is read from the one machine that holds the package; broadcasting would
      // make every machine in the pool stream its own copy back at the same `requestId`.
      case "machine.plugins.asset.read":
      // And the pair that changes what a machine has installed, for the sharpest form of the
      // `machine.node.install` reason: broadcasting an install would download and unpack one
      // person's package onto every machine in the pool, and broadcasting an uninstall would
      // delete it off all of them. A package lives on one machine's disk; the machine is named.
      case "machine.plugins.install":
      case "machine.plugins.uninstall":
      case "machine.node.read":
      case "machine.node.write":
      case "machine.node.install":
      // Computer use, for the same reason: an install puts an app on one machine, and the switch
      // decides whether one machine's sessions may drive its own screen.
      case "machine.computerUse.read":
      case "machine.computerUse.write":
      case "machine.computerUse.install":
      case "machine.computerUse.grant":
      case "machine.codexDaemon.restart":
      // A CLI update closes every process of that CLI on the machine and replaces its binary: a
      // broadcast would do that to every machine in the pool for one button on one machine's page.
      // Native account metadata and defaults belong to one owner's machine; never broadcast.
      case "machine.providerAccounts.read":
      case "machine.providerAccounts.create":
      case "machine.providerAccounts.select":
      case "machine.providerAccounts.retire":
      case "machine.providerAccounts.quota":
      case "machine.providerCli.plan":
      case "machine.providerCli.update":
      // Prompt enhancement (#1001). The settings are one machine's; and `prompt.enhance` **starts a
      // vendor turn on that machine's credits**, so a broadcast would bill every machine in the
      // pool for one draft. The cancel must reach the machine running the turn and no other.
      case "machine.promptEnhancement.read":
      case "machine.promptEnhancement.write":
      case "prompt.enhance":
      case "prompt.enhance.cancel":
      // A draft's `/` menu asks the machine the draft would spawn on: the answer is read from
      // *that* machine's disk (its `~/.claude/commands`, the folder's `.claude/`), so a broadcast
      // would return several lists a caller could not attribute to the folder it named.
      case "commands.list":
      case "fs.listDir":
      case "fs.roots":
      // D1's root-scoped operations address a machine, never a session: the daemon serves its own
      // filesystem, and a remote session has none. Same routing as the two that predate them.
      case "fs.stat":
      case "fs.readFile":
      case "fs.writeFile":
      case "fs.mkdir":
      case "fs.delete":
      case "fs.rename":
      // Hands a file to the machine's own desktop; the daemon refuses it unless the caller is local.
      case "fs.openNative":
      // The one `session.*` command addressed by machine rather than by session, and it has to be
      // named here for exactly that reason: the `default:` arm below routes on `command.sessionId`,
      // which a search does not carry. Falling through to it looked up `sessionMachine.get(
      // undefined)`, missed, and reported the command unsent on a pool where the machine was
      // reachable — and failed this package's `tsc` build, because the field is absent from the
      // type as well as from the value. `sessionIds` is a filter applied *inside* one machine's
      // history, never the address of the request; the daemon answers for its own transcripts only.
      case "session.search":
      // A root's VCS file status (owner, 2026-10-21) names a folder on one machine, like `fs.*`.
      case "vcs.status":
        return route(this.clients.get(command.machineId), command);
      // A plugin call names its machine inside `context` -- the session it is *for* lives there,
      // and the daemon that answers is that machine's, which resolves the caller's role and runs
      // the service. Addressed by that field rather than by `sessionMachine`, so a call for a
      // session this pool has not yet heard of still reaches the machine the frame was opened on.
      case "plugin.call":
      case "plugin.message":
        return route(this.clients.get(command.context.machineId), command);
      case "project.list":
        return broadcast(this.clients.values(), command);
      case "project.remove":
      case "project.reconnect":
      case "worktree.list":
      case "worktree.create": {
        const owner = this.projectMachine.get(command.projectId);
        return owner !== undefined && route(this.clients.get(owner), command);
      }
      case "worktree.remove":
      case "worktree.merge":
      case "worktree.openReview": {
        const owner = this.worktreeOwner.get(command.worktreeId);
        return owner !== undefined && route(this.clients.get(owner.machineId), command);
      }
      case "request.cancel":
        // A cancel names its machine when the caller knows it. Without one it is broadcast: a
        // cancel is idempotent and cheap, and a machine with nothing in flight under that
        // requestId simply answers `outcome: "unknown"`.
        if (command.machineId !== undefined) return route(this.clients.get(command.machineId), command);
        return broadcast(this.clients.values(), command);
      case "binary.frame":
        // Bulk payloads route on the header, which is where a binary frame carries its addressing.
        // Same rule as `sendBinary`, read from the same place — see {@link binaryTarget}.
        return route(this.binaryTarget(command.header), command);
      case "shell.open":
      case "shell.list":
      case "shell.attach":
      case "shell.detach":
      case "shell.input":
      case "shell.resize":
      case "shell.snapshot":
      case "shell.claim":
      case "shell.close":
      case "reply.command.run":
      case "reply.command.attach":
      case "reply.command.detach":
      case "reply.command.stop":
      case "reply.command.input":
      case "reply.command.resize":
        // Shell and reply terminals are **local-only**, and this pool is a set of *remote* machines. A
        // shell command sent over it would be refused at the far end anyway — the daemon requires a
        // server-verified local transport — so forwarding it would spend a round trip to be told no,
        // and broadcasting one would ask every machine in the pool. Dropped here for the same reason
        // `daemon.info` is: the app sends these over its direct transport, which is the only one
        // that can carry them. Reported as not sent, because that is what happened.
        return false;
      case "daemon.info":
      case "daemon.challenge":
      case "daemon.shutdown":
        // Control messages for one local daemon. A relay pool has no single daemon to answer for
        // them, and shutting down a remote machine's daemon is never something a fan-out should
        // do, so they are dropped rather than broadcast. The app sends them over a direct
        // transport only. Reported as not sent, because that is what happened.
        return false;
      default: {
        // Session-scoped, and this annotation is the guard rather than a comment about one: every
        // command the arms above do not name has to carry a top-level `sessionId`. A new family
        // that does not — the plugin and Node-runtime commands were, before they were addressed by
        // machine above — fails this package's
        // `tsc` build here, instead of quietly looking up `sessionMachine.get(undefined)`.
        const scoped: SessionScopedCommand = command;
        const machineId = this.sessionMachine.get(scoped.sessionId);
        if (!machineId) return false;
        return route(this.clients.get(machineId), command);
      }
    }
  }

  /**
   * Bulk payload out over the pool. Routed exactly as the `binary.frame` text command is — one
   * rule, {@link binaryTarget}, applied to the same header — so the two paths cannot disagree
   * about which machine owns a payload.
   *
   * False when there is no route (an unknown or just-removed machine, a session whose owner is not
   * known) or when the pooled client has no binary path of its own. False is not a dead end: the
   * caller falls back to the `binary.frame` text command, which this pool routes identically.
   */
  sendBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array): boolean {
    return this.binaryTarget(header)?.sendBinary?.(header, payload) ?? false;
  }

  /**
   * Inbound bulk payloads from every pooled machine, tagged with the machine they came from.
   *
   * Frames are forwarded as they arrive: they are already chunked by the sender (`seq`/`final`)
   * and the pool adds no reassembly, which matters over the relay, where a sealed 10 MiB payload
   * costs ~883 ms (decisions doc §3.2). The payload bytes are passed through by reference, never
   * copied.
   */
  onBinary(handler: (frame: BinaryFrameMessage) => void): () => void {
    this.binaryHandlers.add(handler);
    return () => this.binaryHandlers.delete(handler);
  }

  /**
   * Whether an inbound binary frame can actually arrive. A pooled client is free to have no binary
   * path, and this pool exposes `onBinary` unconditionally, so shape alone would over-promise and a
   * caller would wait for content that can never come.
   *
   * Conservative on purpose, the way {@link transportInfo} aggregates `mode`: true only when the
   * pool holds at least one machine and *every* one of them can deliver. A mixed pool answers false
   * because this is a transport-wide question — the caller asks before it knows which machine it
   * will read from, and a false refuses the read immediately instead of hanging it.
   */
  canReceiveBinary(): boolean {
    const clients = [...this.clients.values()];
    // Ask each client rather than inspecting its shape. A transport can expose `onBinary` and still
    // be unable to deliver right now - a nested pool with a mixed membership is exactly that - and
    // answering from the shape alone reports a capability nobody has, which hangs the read this
    // method exists to fail fast.
    return clients.length > 0 && clients.every((client) => canReceiveBinaryFrames(client));
  }

  onEvent(handler: (event: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /**
   * Every event, with **the machine it arrived from** beside it.
   *
   * Parity with the Rust pool's `on_machine_event` (`crates/cadre-forwarder/src/multi_machine.rs`),
   * which `cadre ps` has always needed for the same reason a caller needs it here: the payload's own
   * claim about which machine it describes is not evidence, and for some events there is no claim at
   * all.
   *
   * That second case is the one this exists for. `session.list.result` with `sessions: []` names no
   * machine anywhere in its payload, so "this machine answered and has nothing" and "this machine
   * has not answered yet" arrive as *byte-identical* frames. A subscriber that wanted to tell them
   * apart -- to draw a count rather than a spinner, say -- could not, and no amount of restamping
   * fixes it, because there is nothing in an empty array to restamp. The attribution is only
   * available here, where the subscription is bound to one machine.
   *
   * Delivered **after** {@link attributeSummaries}, so the two channels never disagree about whose
   * sessions these are.
   */
  onMachineEvent(handler: (machineId: string, event: DaemonEventMsg) => void): () => void {
    this.machineHandlers.add(handler);
    return () => this.machineHandlers.delete(handler);
  }

  async close(): Promise<void> {
    this.closed = true;
    const clients = [...this.clients.values()];
    for (const unsubscribe of this.unsubscribers.values()) unsubscribe();
    this.clients.clear();
    this.ready.clear();
    this.unsubscribers.clear();
    this.sessionMachine.clear();
    this.projectMachine.clear();
    this.worktreeOwner.clear();
    // Announced, not merely forgotten: a subscriber holding "machine unreachable" for a pool that no
    // longer exists would keep a row marked unreachable after the connection it belonged to is gone.
    this.credentialRefused = undefined;
    for (const machineId of [...this.failures.keys()]) this.clearDialFailure(machineId);
    this.dialHandlers.clear();
    await Promise.all(clients.map((client) => this.closeClient(client)));
  }

  private clock(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * Remember that this machine could not be dialled, and widen its window.
   *
   * `attempts` counts *consecutive* failures, so the window doubles only while the machine keeps
   * refusing. A machine that connects and is then dropped by its daemon starts again from the base
   * interval, because {@link clearDialFailure} ran on the successful dial - which is the honest
   * reading of "it worked, then it stopped working", and still bounds a flapping member to one dial
   * per {@link DIAL_BASE_MS} instead of one per store update.
   */
  private recordDialFailure(machineId: string, err: unknown): void {
    const attempts = (this.failures.get(machineId)?.attempts ?? 0) + 1;
    if (err instanceof RelayCredentialRefusedError) {
      this.credentialRefused = err;
      const failure: MachineDialFailure = {
        machineId,
        attempts,
        reason: err.message,
        retryAfter: Number.POSITIVE_INFINITY,
        final: true,
      };
      this.failures.set(machineId, failure);
      this.announceDialChange({ machineId, failure });
      return;
    }
    const baseMs = this.options.dialBackoff?.baseMs ?? DIAL_BASE_MS;
    const maxMs = this.options.dialBackoff?.maxMs ?? DIAL_MAX_MS;
    const failure: MachineDialFailure = {
      machineId,
      attempts,
      reason: err instanceof Error ? err.message : String(err),
      retryAfter: this.clock() + Math.min(baseMs * 2 ** (attempts - 1), maxMs),
    };
    this.failures.set(machineId, failure);
    this.announceDialChange({ machineId, failure });
  }

  private clearDialFailure(machineId: string): void {
    if (!this.failures.delete(machineId)) return;
    this.announceDialChange({ machineId });
  }

  private announceDialChange(change: MachineDialChange): void {
    for (const handler of [...this.dialHandlers]) {
      try {
        handler(change);
      } catch { /* a subscriber's problem, not this pool's */ }
    }
  }

  private createClient(machineId: string): SessionTransport {
    return this.options.clientFactory?.(machineId) ?? new RelayTransportClient({
      relayUrl: this.options.relayUrl,
      machineId,
      identity: this.options.identity,
      peerFactory: this.options.peerFactory,
      relayOnly: this.options.relayOnly,
      scopedLoopback: this.options.scopedLoopback?.(machineId),
      fetchImpl: this.options.fetchImpl,
      credentials: this.credentials,
      socketFactory: this.options.socketFactory,
      dataPathRetry: this.options.dataPathRetry,
      log: this.options.log,
      onKeyAccessFailure: this.options.onKeyAccessFailure,
      onKeyAccessRestored: this.options.onKeyAccessRestored,
      machineKeyPins: this.options.machineKeyPins,
      onMachineKeyChanged: this.options.onMachineKeyChanged,
      allowRelayKey: typeof this.options.allowRelayKey === "function"
        ? this.options.allowRelayKey(machineId)
        : this.options.allowRelayKey,
    });
  }

  /**
   * One subscription per machine, covering both directions of inbound traffic, released by one
   * disposer. Binary rides the same lifecycle as text so a machine that joins or leaves mid-flight
   * cannot end up half-subscribed: `addMachine`'s connect race and `removeMachine` already call
   * this disposer, and a pooled client with no binary path simply contributes nothing to release.
   */
  private subscribe(machineId: string, client: SessionTransport): () => void {
    // Both callbacks carry `client`, and delivery checks it is still the machine's current one.
    // Unsubscribing does not retract a callback already in flight, so after remove-then-re-add an
    // old client's frame would arrive stamped with the machine's id and be indistinguishable from
    // the replacement's - satisfying the wrong read, or corrupting one in progress.
    let released = false;
    const offEvent = client.onEvent((event) => {
      if (!released && this.clients.get(machineId) === client) this.forward(machineId, event);
    });
    let offBinary: (() => void) | undefined;
    let offClose: (() => void) | undefined;
    let offReconnect: (() => void) | undefined;
    // Idempotent: `removeMachine`, the lost-add race in `addMachine` and the close handler below can
    // all reach this, and an underlying transport is not obliged to tolerate a double release.
    const release = (): void => {
      if (released) return;
      released = true;
      for (const off of [offEvent, offBinary, offClose, offReconnect]) {
        try { off?.(); } catch { /* Keep releasing the remaining subscriptions. */ }
      }
    };
    try {
      offBinary = client.onBinary?.((frame) => {
        if (!released && this.clients.get(machineId) === client) this.forwardBinary(machineId, frame);
      });
      // Forwarded without the machine, like a close: the pool has one connection state, and a
      // subscriber re-attaching from the last seq it holds loses nothing by asking a machine that
      // did not drop - the daemon answers from that seq, which is nothing new.
      offReconnect = client.onReconnect?.(() => {
        if (released || this.clients.get(machineId) !== client) return;
        for (const handler of [...this.reconnectHandlers]) {
          try {
            handler();
          } catch { /* a subscriber's problem, not this pool's */ }
        }
      });
      /**
       * A member that dies takes its machine out of the pool, and the *last* one to die takes the
       * pool with it.
       *
       * Not forwarded per machine, because `SessionTransport` has one connection state and the
       * engine has one status: a pool that still reaches three of four machines is connected. What
       * the engine must not be told is that a pool reaching nothing is fine.
       *
       * The member is released and closed here, not merely forgotten. Dropping it from the maps
       * alone would leave this pool's three subscriptions live on a dead client with no disposer
       * left to reach them - `removeMachine` and `close` both look the disposer up by machine id -
       * and would leave the client's own socket, data channel and retry timer running.
       */
      offClose = client.onClose?.((info) => {
        if (released || this.clients.get(machineId) !== client) return;
        this.clients.delete(machineId);
        this.ready.delete(machineId);
        this.unsubscribers.delete(machineId);
        this.pruneMachineSessions(machineId);
        release();
        void this.closeClient(client);
        // A member that died is as unreachable as one that never answered, and the reconciler that
        // re-adds it runs on every store update. Without a window here a daemon that accepts a
        // socket and drops it immediately is re-dialled per transcript line, which is the same hot
        // loop the failed-dial path exists to stop.
        this.recordDialFailure(machineId, new Error(info.reason ?? `machine "${machineId}" disconnected`));
        this.announceCloseIfEmpty(info.reason ?? `machine "${machineId}" disconnected`);
      });
    } catch (err) {
      // Subscribing threw, so the subscriptions above would leak with no disposer to release them -
      // the caller only ever gets one.
      release();
      throw err;
    }
    return release;
  }

  /** See {@link SessionTransport.onClose}. */
  onClose(handler: (info: TransportCloseInfo) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  /** See {@link SessionTransport.onReconnect}: any member coming back is reported. */
  onReconnect(handler: () => void): () => void {
    this.reconnectHandlers.add(handler);
    return () => this.reconnectHandlers.delete(handler);
  }

  /** See {@link SessionTransport.resume}: every member checks its own connection. */
  resume(): void {
    for (const client of this.clients.values()) client.resume?.();
  }

  /** Report an unexpected empty pool once per outage. Initial idle and deliberate close stay quiet. */
  private announceCloseIfEmpty(reason: string): void {
    if (this.closed || this.outageAnnounced || this.clients.size > 0) return;
    this.outageAnnounced = true;
    for (const handler of [...this.closeHandlers]) {
      try {
        handler({ reason });
      } catch { /* a subscriber's problem, not this pool's */ }
    }
  }

  /**
   * The one place a binary frame's machine is decided: the header's own `machineId`, or the machine
   * that owns its session. A header with neither has no route and is dropped, exactly as an
   * unroutable text command is.
   */
  private binaryTarget(header: BinaryFrameHeaderMsg): SessionTransport | undefined {
    const machineId = header.machineId
      ?? (header.sessionId === undefined ? undefined : this.sessionMachine.get(header.sessionId));
    return machineId === undefined ? undefined : this.clients.get(machineId);
  }

  /** Keep the first live owner for an id. A later machine must not retarget it. */
  private claimSession(sessionId: string, machineId: string): void {
    const owner = this.sessionMachine.get(sessionId);
    if (owner === undefined || owner === machineId) this.sessionMachine.set(sessionId, machineId);
  }

  private claimProject(projectId: string, machineId: string): void {
    const owner = this.projectMachine.get(projectId);
    if (owner === undefined || owner === machineId) this.projectMachine.set(projectId, machineId);
  }

  private claimWorktree(worktreeId: string, owner: { machineId: string; projectId: string }): void {
    const held = this.worktreeOwner.get(worktreeId);
    if (held === undefined || held.machineId === owner.machineId) this.worktreeOwner.set(worktreeId, owner);
  }

  private forward(machineId: string, event: DaemonEventMsg): void {
    if (event.type === "session.list.result") {
      for (const session of event.sessions) this.claimSession(session.sessionId, machineId);
    } else if ("sessionId" in event && typeof event.sessionId === "string") {
      this.claimSession(event.sessionId, machineId);
    }
    // Learn ownership before subscribers can synchronously request the new project's worktrees.
    // The source connection is authoritative, not the machine id in the event payload.
    if (event.type === "project.list.result") {
      const present = new Set(event.projects.map((project) => project.projectId));
      for (const [id, owner] of this.projectMachine) {
        if (owner === machineId && !present.has(id)) this.forgetProject(id, machineId);
      }
      for (const project of event.projects) this.claimProject(project.projectId, machineId);
    } else if (event.type === "project.lifecycle") {
      if (event.change === "removed") this.forgetProject(event.project.projectId, machineId);
      else this.claimProject(event.project.projectId, machineId);
    } else if (event.type === "worktree.list.result") {
      for (const [id, owner] of this.worktreeOwner) {
        if (owner.machineId === machineId && owner.projectId === event.projectId) this.worktreeOwner.delete(id);
      }
      for (const worktree of event.worktrees) this.claimWorktree(worktree.worktreeId, { machineId, projectId: event.projectId });
    } else if (event.type === "worktree.lifecycle") {
      if (event.change === "removed") {
        if (this.worktreeOwner.get(event.worktree.worktreeId)?.machineId === machineId) this.worktreeOwner.delete(event.worktree.worktreeId);
      } else this.claimWorktree(event.worktree.worktreeId, { machineId, projectId: event.worktree.projectId });
    }
    const attributed = attributeMachineRecords(machineId, event);
    for (const handler of this.handlers) handler(attributed);
    for (const handler of this.machineHandlers) handler(machineId, attributed);

  }

  /**
   * Stamp the source machine on the way in, so a caller holding one subscription for the whole pool
   * can tell whose bytes these are.
   *
   * The id is the pool's own — the subscription this frame arrived on is bound to exactly one
   * machine — and it overrides whatever the header carried. Attribution is something the pool
   * knows; taking the sender's word for it would let a machine label its bytes as another's, and
   * the header is not authenticated (the relay authenticates the *frame*, not this field). The
   * header is copied only when the value actually changes; the payload is never copied.
   */
  private forwardBinary(machineId: string, frame: BinaryFrameMessage): void {
    const tagged: BinaryFrameMessage = frame.header.machineId === machineId
      ? frame
      : { header: { ...frame.header, machineId }, payload: frame.payload };
    for (const handler of this.binaryHandlers) handler(tagged);
  }

  private forgetProject(projectId: string, machineId: string): void {
    if (this.projectMachine.get(projectId) === machineId) this.projectMachine.delete(projectId);
    for (const [id, owner] of this.worktreeOwner) {
      if (owner.machineId === machineId && owner.projectId === projectId) this.worktreeOwner.delete(id);
    }
  }

  private pruneMachineSessions(machineId: string): void {
    for (const [id, owner] of this.projectMachine) {
      if (owner === machineId) this.projectMachine.delete(id);
    }
    for (const [id, owner] of this.worktreeOwner) {
      if (owner.machineId === machineId) this.worktreeOwner.delete(id);
    }
    for (const [sessionId, owner] of this.sessionMachine) {
      if (owner === machineId) this.sessionMachine.delete(sessionId);
    }
  }

  private async closeClient(client: SessionTransport): Promise<void> {
    try {
      await client.close();
    } catch {
      // Best-effort cleanup; routing state is already gone.
    }
  }
}

/**
 * The source machine, stamped over the daemon-local ids carried by sessions and projects.
 *
 * The same rule as {@link MultiMachineTransport.forwardBinary}, applied to the field a summary
 * carries rather than to a binary header: **attribution is something the pool knows**, and the
 * subscription this event arrived on is bound to exactly one machine. A daemon's own claim is not
 * evidence, and here it is regularly wrong rather than merely untrusted.
 *
 * `SessionSummary.machineId` is whatever `session.spawn` asked with -- `ops.rs` copies
 * `command.machine_id` verbatim -- or, for a conversation the mirror discovered, the id the daemon
 * fixed at *startup*. Both are `"local"` on the ordinary onboarding path: the app is running before
 * the box is enrolled, so cadred is called `"local"` when it stamps, and the GUI says `"local"` when
 * it spawns from the local context. Nothing restamps either afterwards. Those sessions still reach
 * the relay -- they carry the daemon's default binding, which is picked up while it runs -- so every
 * member of the workspace was handed a machine id no roster has ever named, and
 * `groupSessionsByMachine` did the only thing it could with it: synthesize an off-roster machine
 * called `local`, holding somebody else's conversations, on a workspace nobody put it in.
 *
 * Copied only when a value actually changes, so the common case (a spawn that named the right
 * machine) allocates nothing.
 */
export function attributeMachineRecords(machineId: string, event: DaemonEventMsg): DaemonEventMsg {
  if (event.type === "session.list.result") {
    if (event.sessions.every((session) => session.machineId === machineId)) return event;
    return {
      ...event,
      sessions: event.sessions.map((session) =>
        session.machineId === machineId ? session : { ...session, machineId }),
    };
  }
  if (event.type === "session.lifecycle") {
    if (event.summary.machineId === machineId) return event;
    return { ...event, summary: { ...event.summary, machineId } };
  }
  // The project id and path still identify the same daemon record; only its routing id changes.
  if (event.type === "project.list.result") {
    if (event.projects.every((project) => project.machineId === machineId)) return event;
    return { ...event, projects: event.projects.map((project) =>
      project.machineId === machineId ? project : { ...project, machineId }) };
  }
  if (event.type === "project.lifecycle") {
    if (event.project.machineId === machineId) return event;
    return { ...event, project: { ...event.project, machineId } };
  }
  return event;
}
