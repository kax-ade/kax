/**
 * Reconstructs the conversation out of a Claude transcript's `uuid`/`parentUuid`
 * graph, so a reader shows the thread the human is in rather than every line the
 * file happens to hold.
 *
 * A transcript is **not** a list of turns. Records carry `uuid` and `parentUuid`,
 * and the result is a tree: rewinding a conversation (edit the prompt, escape and
 * re-send, interrupt and continue) leaves the abandoned branch in the file and
 * hangs the new one off an older parent. Read straight through in file order —
 * which is what a normalizer without this class does — the two branches
 * interleave, and the reader sees the same prompt three times followed by a reply
 * to one of them.
 *
 * Measured over the 418 main transcripts in `~/.claude/projects` on this machine
 * (Claude Code 2.1.x, 108k+ records), the graph has four properties the naive
 * reading of "walk parentUuid to a leaf" gets wrong:
 *
 *  - **Most forks are not branches.** An assistant message with N tool_use blocks
 *    is written as N chained `assistant` records that all share one `message.id`,
 *    and each `tool_result` attaches to the record holding *its* `tool_use`. So a
 *    perfectly linear turn forks: 54 of 60 sampled files contain such a fork, and
 *    the leaf-to-root path through one of them drops whole tool calls.
 *  - **Late children attach to old parents.** Claude Code flushes chains of
 *    `system` records minutes after the turn they annotate, parented far back up
 *    the thread. Treating those as a fork would delete the intervening turns.
 *  - **A real rewind looks like this and only this:** two or more `user`/
 *    `assistant` records that share a parent, are not part of one API message,
 *    and are not tool results. Applying that rule to the corpus prunes 81 of
 *    75,076 records (0.11%), in 23 files, and every pruned record is a human turn
 *    that was edited and re-sent (plus the attachments hanging off it).
 *  - **Sidechains are a separate graph.** `isSidechain: true` records have their
 *    own roots (`parentUuid: null`). Claude Code 2.1.x writes them to
 *    `<session>/subagents/agent-*.jsonl` rather than inline — 0 of 418 main
 *    transcripts contain one — but older versions inlined them, and a sidechain
 *    root sharing "the root" with the main thread would let one delete the other.
 *
 * Hence: keep file order, drop only what a fork superseded, and never let a
 * sidechain and the main thread compete.
 *
 * **Why push/flush rather than a function.** A fork is only knowable once the
 * winning sibling arrives, so pruning is retroactive by nature. Decisions are
 * therefore taken per *batch*: everything pushed since the last {@link flush} is
 * resolved together, so a branch superseded inside one batch is dropped before the
 * caller ever sees it, while a fork that supersedes a record from an *earlier*
 * batch cannot be unsent and is announced with a `rewound` marker instead of
 * silently interleaving. Nothing is buffered waiting for a parent that may never
 * come.
 *
 * That two-batch case is what this shape was built for — an append-only tail of a
 * live session, watched while the human rewinds it. That reader is
 * `crates/cadre-adapter` now; the only caller left here hands over a finished file
 * and flushes once (`./transcript.ts`), so it never reaches a `rewound` marker.
 * The machinery is kept, and kept tested, because it is what makes the one-batch
 * case correct rather than accidental: the same rule that defers a fork decision
 * to the end of a batch is what lets a whole file resolve without emitting a
 * single abandoned draft.
 *
 * **Roots never compete, and neither do orphans.** Pruning needs a parent to
 * compete under, and a record with `parentUuid: null` — or one whose parent is
 * older than the window — has none. That is deliberate rather than an oversight:
 * no `user` or `assistant` record in 250 measured files is a main-lane root (a
 * transcript opens with an `attachment` and the first turn hangs off it), so a
 * virtual root would be a rule with no observed input and a severe failure mode,
 * since the plausible producers of a second root — a compaction boundary, a
 * session resumed into the same file — are *continuations* whose predecessor it
 * would delete. An orphan is likewise always emitted: the backfill window opens
 * mid-conversation, and its first records are orphans by construction.
 *
 * **Bounded.** At most `maxNodes` records are remembered. Beyond that the oldest
 * are forgotten and their later children read as orphans, which is the same
 * degradation as attaching mid-file: an orphan is always emitted, never dropped.
 * Measured parent→child distance is 1 line at the median, 10 at p99.9 and 354 at
 * the maximum, so the default leaves an order of magnitude of headroom.
 */

/** What a batch resolved to, in the order it should reach the reader. */
export type ThreadItem =
  /** A transcript line that survives, with its parsed form when it was JSON. */
  | { kind: "record"; line: string; record?: Record<string, unknown> }
  /** An aside about the *shape* of the thread, which the caller maps to `status`. */
  | { kind: "marker"; phase: MarkerPhase; detail?: string };

export type MarkerPhase = "rewound" | "subagent_start" | "subagent_end";

export interface ClaudeThreadOptions {
  /** How many records to remember. Default 4096; see the note on bounding above. */
  maxNodes?: number;
}

const DEFAULT_MAX_NODES = 4096;
/** The lane of everything that is not a subagent turn. */
const MAIN_LANE = "";

interface Node {
  uuid: string;
  /** Main thread, or the subagent this record belongs to. Lanes never compete. */
  lane: string;
  isAssistant: boolean;
  /** `message.id` of an assistant record: the API message its records reassemble. */
  messageId: string | undefined;
  children: string[];
  /** The most recent child that continued the conversation from here. */
  competingChild: string | undefined;
  pruned: boolean;
  emitted: boolean;
}

interface Pending {
  line: string;
  record: Record<string, unknown> | undefined;
  uuid: string | undefined;
}

export class ClaudeThread {
  /** Insertion-ordered, so eviction drops the oldest record first. */
  private readonly nodes = new Map<string, Node>();
  private pendingItems: Pending[] = [];
  /** Per winning record, how many already-emitted records its arrival superseded. */
  private readonly markers = new Map<string, number>();
  private readonly maxNodes: number;
  /** Lane of the last record emitted, so a subagent run is bracketed once. */
  private lane = MAIN_LANE;
  /**
   * The lane this transcript *is*: {@link MAIN_LANE} for a conversation, the agent's own lane for a
   * subagent's file (`<session>/subagents/agent-*.jsonl`), whose every record is flagged and whose
   * first record is a sidechain root. Decided by the first record linked, as the Rust twin does
   * (`crates/cadre-adapter/src/claude_tail/thread.rs`): a file that is nothing but one subagent reads
   * as that subagent's conversation, with no bracketing markers, while an inline sidechain in a main
   * transcript is still bracketed against the main lane it interrupts (#1035).
   */
  private home = MAIN_LANE;

  constructor(opts: ClaudeThreadOptions = {}) {
    this.maxNodes = Math.max(1, opts.maxNodes ?? DEFAULT_MAX_NODES);
  }

  /** Records held since the last flush. */
  get pending(): number {
    return this.pendingItems.length;
  }

  /** Records remembered, for the bound's sake. */
  get size(): number {
    return this.nodes.size;
  }

  /** Take one transcript line. Nothing is decided until {@link flush}. */
  push(line: string): void {
    let record: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed !== null && typeof parsed === "object") record = parsed as Record<string, unknown>;
    } catch {
      // Left undefined: the normalizer downstream owns what an unparseable line
      // becomes, and a line this class cannot read is still a line it must pass on.
    }
    const uuid = record !== undefined && typeof record.uuid === "string" ? record.uuid : undefined;
    this.pendingItems.push({ line, record, uuid });
  }

  /**
   * Resolve everything pushed since the last call: link it into the graph, prune
   * the branches a fork superseded, and return what survives in file order.
   */
  flush(): ThreadItem[] {
    if (this.pendingItems.length === 0) return [];
    const batch = this.pendingItems;
    this.pendingItems = [];

    // Pass 1 links the whole batch before anything is emitted, which is what lets
    // a fork prune a sibling that arrived earlier in the same batch — the backfill
    // case, where the abandoned branch never has to reach the wire at all.
    for (let i = 0; i < batch.length; i += 1) {
      const item = batch[i]!;
      if (item.uuid !== undefined && item.record !== undefined) this.link(item.uuid, item.record);
    }

    const out: ThreadItem[] = [];
    for (let i = 0; i < batch.length; i += 1) {
      const item = batch[i]!;
      const node = item.uuid === undefined ? undefined : this.nodes.get(item.uuid);
      // A record with no uuid is session bookkeeping (`mode`, `file-history-*`,
      // an unparseable line). It is not in the graph, so it passes through in
      // place and the normalizer decides what it is worth.
      if (node === undefined) {
        out.push({ kind: "record", line: item.line, record: item.record });
        continue;
      }
      if (node.pruned) continue;
      if (this.markers.size > 0) {
        const shown = this.markers.get(node.uuid);
        if (shown !== undefined) {
          this.markers.delete(node.uuid);
          out.push({
            kind: "marker",
            phase: "rewound",
            detail: `the conversation was rewound to an earlier turn; ${shown} record${shown === 1 ? "" : "s"} already shown ${shown === 1 ? "is" : "are"} no longer part of it`,
          });
        }
      }
      if (node.lane !== this.lane) this.pushLaneChange(out, node.lane);
      node.emitted = true;
      out.push({ kind: "record", line: item.line, record: item.record });
    }
    // Markers whose record was itself pruned before it could be emitted are moot.
    this.markers.clear();
    this.evict();
    return out;
  }

  /** Enter or leave a subagent's lane, so its turns are never read as the human's. */
  private pushLaneChange(out: ThreadItem[], lane: string): void {
    if (this.lane !== this.home) out.push({ kind: "marker", phase: "subagent_end", detail: this.lane });
    if (lane !== this.home) out.push({ kind: "marker", phase: "subagent_start", detail: lane });
    this.lane = lane;
  }

  private link(uuid: string, record: Record<string, unknown>): void {
    // A uuid seen twice is a corrupt or rewritten record (none in the 150 files
    // measured). Keeping the first linkage bounds `children` and, more to the
    // point, stops the second copy from being read as a fork of itself — which
    // would prune the node both copies share and lose the record entirely.
    if (this.nodes.has(uuid)) return;
    const parentUuid = typeof record.parentUuid === "string" ? record.parentUuid : undefined;
    // The first record decides what this transcript is (see `home`): a sidechain *root* opening the
    // file is a subagent's own transcript.
    if (this.nodes.size === 0 && parentUuid === undefined) {
      const lane = laneOf(record);
      if (lane !== MAIN_LANE) {
        this.home = lane;
        this.lane = lane;
      }
    }
    // Looked up before the node is inserted, so a record claiming itself as its
    // own parent becomes an orphan rather than a cycle.
    const parent = parentUuid === undefined ? undefined : this.nodes.get(parentUuid);
    const node: Node = {
      uuid,
      lane: laneOf(record),
      isAssistant: record.type === "assistant",
      messageId: messageIdOf(record),
      children: [],
      competingChild: undefined,
      pruned: parent?.pruned === true,
      emitted: false,
    };
    this.nodes.set(uuid, node);
    if (parent === undefined) return;
    parent.children.push(uuid);
    if (node.pruned || !competes(record, node, parent)) return;

    const superseded = parent.competingChild;
    parent.competingChild = uuid;
    if (superseded === undefined) return;
    // Two records continue the conversation from the same point: the later one is
    // where the human went, and everything under the earlier one is a branch they
    // left. Announce it only if some of it is already on the wire — inside one
    // batch the loser is dropped before anyone sees it.
    //
    // A debt owed by the loser is inherited, not forgotten: three siblings in one
    // batch means the second is pruned before it could carry the first's marker,
    // and the reader would otherwise be moved twice and told nothing.
    const shown = this.prune(superseded) + (this.markers.get(superseded) ?? 0);
    this.markers.delete(superseded);
    if (shown > 0) this.markers.set(uuid, shown);
  }

  /**
   * Prune a subtree. Returns how much of it the reader has already been shown —
   * including anything a record inside it had itself superseded but not yet
   * reported, since that debt would otherwise be dropped when this branch goes.
   */
  private prune(root: string): number {
    let shown = 0;
    const stack = [root];
    while (stack.length > 0) {
      const node = this.nodes.get(stack.pop() as string);
      if (node === undefined || node.pruned) continue;
      node.pruned = true;
      if (node.emitted) shown++;
      shown += this.markers.get(node.uuid) ?? 0;
      this.markers.delete(node.uuid);
      for (const child of node.children) stack.push(child);
    }
    return shown;
  }

  private evict(): void {
    if (this.nodes.size <= this.maxNodes) return;
    for (const uuid of this.nodes.keys()) {
      if (this.nodes.size <= this.maxNodes) return;
      this.nodes.delete(uuid);
    }
  }
}

function laneOf(record: Record<string, unknown>): string {
  if (record.isSidechain !== true) return MAIN_LANE;
  return typeof record.agentId === "string" && record.agentId.length > 0 ? record.agentId : "subagent";
}

function messageIdOf(record: Record<string, unknown>): string | undefined {
  if (record.type !== "assistant") return undefined;
  const id = (record.message as { id?: unknown } | undefined)?.id;
  return typeof id === "string" ? id : undefined;
}

/**
 * Does this record continue the conversation from its parent — such that a second
 * one doing the same means the first was abandoned?
 *
 * Everything excluded here is excluded because the corpus says it forks the graph
 * without forking the conversation:
 *
 *  - **another lane** — a sidechain root shares `parentUuid: null` with the main
 *    thread's root and is not an alternative to it;
 *  - **anything but `user`/`assistant`** — `attachment` and `system` records hang
 *    off the turn they belong to, and `system` chains in particular are flushed
 *    late against an ancestor several turns back;
 *  - **an assistant record under an assistant record** — an assistant message with
 *    several content blocks is chained across records that all carry one
 *    `message.id` (present on all 77,869 assistant records measured). Records
 *    whose ids are *missing* are treated the same way rather than as a branch: a
 *    wrong prune here deletes a tool call for good, and sparing them costs
 *    nothing, since no assistant record in the corpus is pruned by this clause;
 *  - **a tool result** — it answers a `tool_use` rather than continuing from it,
 *    and parallel calls make several of them siblings of the chain. Recognised by
 *    content shape rather than by matching `tool_use_id` against the parent, so a
 *    result that hangs off a record other than the one holding its call can still
 *    never be mistaken for a branch.
 */
function competes(record: Record<string, unknown>, node: Node, parent: Node): boolean {
  if (node.lane !== parent.lane) return false;
  if (record.type !== "user" && record.type !== "assistant") return false;
  if (node.isAssistant && parent.isAssistant && !separateMessages(node, parent)) return false;
  if (record.type === "user" && isToolResult(record)) return false;
  return true;
}

/** Two assistant records *known* to belong to different API messages. */
function separateMessages(a: Node, b: Node): boolean {
  return a.messageId !== undefined && b.messageId !== undefined && a.messageId !== b.messageId;
}

function isToolResult(record: Record<string, unknown>): boolean {
  const content = (record.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return false;
  return content.some((block: unknown) => (block as { type?: unknown } | null)?.type === "tool_result");
}
