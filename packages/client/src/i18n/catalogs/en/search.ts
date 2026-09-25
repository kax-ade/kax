/**
 * search strings. Key scheme: `search.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * Two conventions worth naming here, because this area is unusually sentence-heavy:
 *
 * - **The coverage lines are whole sentences, not counted fragments.** "2 of 3 machines answered"
 *   interpolates both numbers rather than gluing a count onto "of" -- the word order differs
 *   between locales and a fragment cannot be translated on its own.
 * - **The token help is one key per token, with the syntax inline.** `machine:name` is not a
 *   translatable string, but the clause explaining it is, and splitting them would leave a
 *   translator with a verb phrase and no idea what it attaches to.
 */
export const search = {
  panel: {
    title: "Search all chats",
    /** The `aria-label` of the region, distinct from the visible heading a test may also match. */
    regionAria: "global search",
    placeholder: "Search every conversation",
    inputAria: "search query",
    submit: "Search",
    cancel: "Stop",
    clear: "Clear",
    clearAria: "clear search query",
    /** Shown while at least one machine has not answered, beside the count that already has. */
    searching: "Searching…",
    resultCount: "{{count}} results",
    resultCountOne: "1 result",
    noMachines: "No machine is connected, so there is nothing to search.",
    /** The one thing a search cannot do: run with neither a term nor a filter. */
    needQuery: "Type a word to look for, or a filter like from:me.",
    /**
     * Why a filter naming nothing stops the search instead of being ignored: dropping it would
     * widen the very search it was written to narrow, and answer a question nobody asked.
     */
    unresolved: "{{problem}} Searching without that filter would search everything, so nothing was searched.",
    errorAria: "search error",
  },
  /**
   * The search-options popup: the list of filters the box understands, offered under the caret the
   * moment it lands there. Discord's flow, and the reason these strings are not the `tokens.*`
   * ones: a cheat-sheet line is a whole sentence with the syntax inside it, and a popup row is a
   * two-column thing - the filter on the left, what it does on the right - so the syntax must not
   * be repeated in the prose or every row reads it twice.
   */
  options: {
    heading: "Search options",
    /** The `aria-label` of the popup in its filter-list mode, distinct from the value list's. */
    listAria: "search options",
    machine: "only that machine",
    in: "only that conversation",
    from: "who said it - me, agent, tool, system",
    before: "on or before that date",
    after: "on or after that date",
    during: "on that day",
    has: "what the message contains - code, file, link, tool, error",
    kind: "the raw event kind",
  },
  tokens: {
    heading: "Filters",
    machine: "machine:name - only that machine",
    session: "in:name - only that conversation",
    from: "from:me, from:agent, from:tool, from:system - who said it",
    date: "after:7d, before:2026-08-20, during:yesterday - when",
    has: "has:code, has:file, has:link, has:tool, has:error - what the message contains",
    kind: "kind:user_message - the raw event kind",
    phrase: "\"exact phrase\" - words that must appear together",
    removeAria: "remove filter {{token}}",
    /** The suggestion list under the caret. Its own label because tests select on the listbox. */
    suggestionsAria: "filter suggestions",
    unknownMachine: "No machine matches {{value}}.",
    unknownSession: "No conversation matches {{value}}.",
    badDate: "{{value}} is not a date. Try 2026-08-20, today, yesterday or 7d.",
    badAuthor: "{{value}} is not a sender. Try me, agent, tool or system.",
    badHas: "{{value}} is not a content type. Try code, file, link, tool or error.",
    badKind: "{{value}} is not an event kind.",
  },
  sort: {
    label: "Sort",
    labelAria: "sort results",
    relevant: "Most relevant",
    newest: "Newest first",
    oldest: "Oldest first",
  },
  facets: {
    heading: "Narrow by",
    machines: "Machine",
    sessions: "Conversation",
    authors: "Sender",
    /** Facet counts are over the results, never over the corpus -- said out loud, not implied. */
    scopeNote: "Counts are over the results below.",
    applyAria: "narrow to {{label}}",
  },
  coverage: {
    /** The multi-machine analogue of "showing N of M". Without it a partial answer reads as whole. */
    complete: "{{answered}} of {{total}} machines answered.",
    partialAria: "search coverage",
    failed: "No answer from {{machines}}.",
    truncated: "{{machines}} stopped early, so there may be more history to search.",
    scanned: "{{count}} conversations read.",
    retry: "Search again",
  },
  results: {
    listAria: "search results",
    open: "Open",
    openAria: "open {{session}}",
    openHitAria: "open {{session}}, match {{n}}: {{excerpt}}",
    /** The author badge on a card. Four values, one key each, because they are labels not data. */
    authorUser: "You",
    authorAgent: "Agent",
    authorTool: "Tool",
    authorSystem: "System",
    hitCount: "{{count}} matches",
    hitCountOne: "1 match",
    /**
     * Said on every card, because it is the honest limit of what clicking does today: the transcript
     * renders a sliding window with no per-message anchor, so there is nothing to scroll to yet.
     */
    opensSession: "Opens the conversation.",
    unnamedSession: "Untitled conversation",
  },
  empty: {
    idle: "Search every conversation on every machine you can reach.",
    idleHint: "Words match anywhere in a message. Add filters to narrow it down.",
    noResults: "Nothing matched {{query}}.",
    noResultsHint: "Try fewer words, or drop a filter.",
    /**
     * Pressing Stop is not a result, and must never be rendered as one. A cancelled fan-out comes
     * back with no hits, which is byte-for-byte what "nothing is there" looks like -- so the state
     * is named rather than inferred, or the panel would make a claim about history it never read.
     */
    stopped: "Search stopped.",
    stoppedHint: "{{query}} was not searched to the end, so this says nothing about what is there.",
    recentHeading: "Recent searches",
    recentClear: "Clear",
    recentClearAria: "clear recent searches",
    recentApplyAria: "search for {{query}} again",
  },
};
