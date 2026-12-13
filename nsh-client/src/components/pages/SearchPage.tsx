import { computed, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { KaxStore } from "../../store";
import type { SessionSummary } from "../../types";
import { Icon } from "../../ui/icons";
import { EYEBROW, formatRelativeTime, PAGE_TITLE } from "../../ui/tokens";
import { basenameOf } from "../../workspace";
import { sessionDisplayTitle } from "../ChatList";

export type SearchSortMode = "relevant" | "newest" | "oldest";

export interface ParsedSearchQuery {
  vendor?: string;
  machine?: string;
  status?: string;
  terms: string[];
}

export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const out: ParsedSearchQuery = { terms: [] };
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  for (const part of parts) {
    const colon = part.indexOf(":");
    if (colon > 0) {
      const key = part.slice(0, colon).toLowerCase();
      const val = part.slice(colon + 1).replace(/^"|"$/g, "").toLowerCase();
      if (key === "vendor" && val) {
        out.vendor = val;
        continue;
      }
      if (key === "machine" && val) {
        out.machine = val;
        continue;
      }
      if (key === "status" && val) {
        out.status = val;
        continue;
      }
    }
    out.terms.push(part.toLowerCase());
  }
  return out;
}

/**
 * Mirrors `packages/client/src/components/GlobalSearch/SearchPanel.tsx`:
 * Single query box carrying token grammar (`vendor:`, `machine:`, `status:`),
 * clickable facet chips that append/remove tokens, client-side sorting, recent searches,
 * and snippet hits jumping directly into sessions.
 */
export function SearchPage(props: { store: KaxStore }) {
  const { store } = props;
  const query = signal<string>("");
  const sortMode = signal<SearchSortMode>("relevant");

  function toggleToken(token: string) {
    const cur = query().trim();
    const parts = cur.split(/\s+/).filter(Boolean);
    if (parts.includes(token)) {
      query.set(parts.filter((p) => p !== token).join(" "));
    } else {
      query.set(cur ? `${cur} ${token}` : token);
    }
  }

  const results = computed<{ session: SessionSummary; snippet: string; score: number }[]>(() => {
    if (!query().trim()) return [];
    const parsed = parseSearchQuery(query());
    const matches: { session: SessionSummary; snippet: string; score: number }[] = [];

    for (const s of store.listed()) {
      if (parsed.vendor && s.vendor.toLowerCase() !== parsed.vendor) continue;
      const machineLabel = store.machineDisplayName(s.machineId, s.origin).toLowerCase();
      if (
        parsed.machine &&
        !machineLabel.includes(parsed.machine) &&
        s.machineId.toLowerCase() !== parsed.machine
      ) {
        continue;
      }
      const tr = parsed.status === "approval" || parsed.terms.length
        ? store.transcripts()[s.sessionId] : undefined;
      if (parsed.status === "approval" && (!tr || tr.approvals.length === 0)) continue;
      if (parsed.status === "archived" && !store.isSessionArchived(s)) continue;

      const title = sessionDisplayTitle(s);
      const hayHeader = `${title} ${s.cwd} ${s.vendor} ${machineLabel}`.toLowerCase();
      const matchedEntry =
        tr?.entries.find((e) =>
          parsed.terms.every((term) => e.text.toLowerCase().includes(term)),
        ) ?? null;

      let score = 1;
      if (parsed.terms.length > 0) {
        const headerHit = parsed.terms.every((t) => hayHeader.includes(t));
        if (!headerHit && !matchedEntry) continue;
        if (headerHit) score += 2;
        if (matchedEntry) score += 1;
      }

      const snippet = matchedEntry
        ? matchedEntry.text.slice(0, 140)
        : s.cwd
          ? `${s.vendor} · ${s.cwd}`
          : s.vendor;
      matches.push({ session: s, snippet, score });
    }

    const mode = sortMode();
    matches.sort((a, b) => {
      if (mode === "relevant" && b.score !== a.score) return b.score - a.score;
      const at = Date.parse(a.session.modifiedAt || a.session.startedAt || "") || 0;
      const bt = Date.parse(b.session.modifiedAt || b.session.startedAt || "") || 0;
      return mode === "oldest" ? at - bt : bt - at;
    });

    return matches;
  });

  const FACETS = [
    { label: "Claude", token: "vendor:claude" },
    { label: "Codex", token: "vendor:codex" },
    { label: "Gemini", token: "vendor:gemini" },
    { label: "Local", token: "machine:local" },
    { label: "Needs Approval", token: "status:approval" },
    { label: "Archived", token: "status:archived" },
  ];

  return (
    <Scroll class="flex-1 bg-background" contentClass="p-6 items-center">
      <View class="w-full max-w-3xl gap-4">
        <View class="gap-1">
          <Text class={PAGE_TITLE}>Search conversations</Text>
          <Text class="text-muted-foreground text-xs">
            Filter by text or tokens like `vendor:claude`, `machine:local`, `status:approval`.
          </Text>
        </View>

        {/* Query Bar + Sort */}
        <View class="flex-row items-center gap-2">
          <View class="flex-1 flex-row items-center gap-2 px-3 py-1.5 rounded-lg bg-card border border-input/60">
            <Icon name="search" size={14} tone="muted" />
            <Input
              testID="global-search-input"
              class="flex-1 bg-transparent text-foreground text-sm"
              placeholder="Search titles, paths, and loaded transcript text..."
              value={query()}
              onChange={(e) => query.set(e.value)}
              onSubmit={() => store.rememberSearch(query())}
            />
            {query().trim() ? (
              <Button class="px-1.5 py-0.5 rounded hover:bg-row-hover" onPress={() => query.set("")}>
                <Icon name="x" size={12} tone="muted" />
              </Button>
            ) : null}
          </View>

          <View class="flex-row items-center gap-1">
            {(["relevant", "newest", "oldest"] as SearchSortMode[]).map((mode) => (
              <Button
                testID={`search-sort-${mode}`}
                class={
                  sortMode() === mode
                    ? "px-2.5 py-1.5 rounded-md bg-row-selected"
                    : "px-2.5 py-1.5 rounded-md hover:bg-row-hover"
                }
                onPress={() => sortMode.set(mode)}
              >
                <Text
                  class={
                    sortMode() === mode
                      ? "text-foreground text-xs font-medium"
                      : "text-muted-foreground text-xs"
                  }
                >
                  {mode[0].toUpperCase() + mode.slice(1)}
                </Text>
              </Button>
            ))}
          </View>
        </View>

        {/* Facet Chips */}
        <View class="flex-row flex-wrap items-center gap-1.5">
          {FACETS.map((f) => {
            const active = () => query().split(/\s+/).includes(f.token);
            return (
              <Button
                testID={`search-facet-${f.token}`}
                class={
                  active()
                    ? "px-2.5 py-1 rounded-full bg-primary"
                    : "px-2.5 py-1 rounded-full bg-card border border-border hover:bg-row-hover"
                }
                onPress={() => toggleToken(f.token)}
              >
                <Text
                  class={
                    active()
                      ? "text-primary-foreground text-[11px] font-medium"
                      : "text-foreground text-[11px]"
                  }
                >
                  {f.label}
                </Text>
              </Button>
            );
          })}
        </View>

        {/* Recent Searches */}
        {store.recentSearches().length > 0 && !query().trim() ? (
          <View class="gap-1.5">
            <View class="flex-row items-center justify-between">
              <Text class={EYEBROW}>Recent searches</Text>
              <Button class="px-1.5 py-0.5 rounded hover:bg-row-hover" onPress={() => store.clearRecentSearches()}>
                <Text class="text-muted-foreground text-[11px]">Clear</Text>
              </Button>
            </View>
            <View class="flex-row flex-wrap gap-1.5">
              {store.recentSearches().map((recent) => (
                <Button
                  class="px-2.5 py-1 rounded-md bg-accent hover:bg-row-selected"
                  onPress={() => query.set(recent)}
                >
                  <Text class="text-foreground text-xs">{recent}</Text>
                </Button>
              ))}
            </View>
          </View>
        ) : null}

        {/* Results */}
        {query().trim() ? <View class="gap-1.5">
          <Text class={EYEBROW}>{`${results().length} matching sessions`}</Text>

          {results().length === 0 ? (
            <View class="p-6 rounded-lg bg-card border border-border items-center gap-1">
              <Text class="text-foreground text-sm font-medium">No matching conversations</Text>
              <Text class="text-muted-foreground text-xs">
                Try broadening your query or clearing facet filters.
              </Text>
            </View>
          ) : (
            results().map(({ session, snippet }) => (
              <Button
                testID={`search-hit-${session.sessionId}`}
                class="p-3 rounded-lg bg-card border border-border hover:bg-row-hover gap-1"
                onPress={() => {
                  if (query().trim()) store.rememberSearch(query());
                  store.selectSession(session.sessionId);
                }}
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-foreground text-xs font-semibold truncate flex-1">
                    {sessionDisplayTitle(session)}
                  </Text>
                  <View class="flex-row items-center gap-2">
                    <Text class="text-muted-foreground text-[11px]">{session.vendor}</Text>
                    <Text class="text-muted-foreground text-[11px]">
                      {formatRelativeTime(session.modifiedAt || session.startedAt)}
                    </Text>
                  </View>
                </View>
                <Text class="text-muted-foreground text-xs line-clamp-2">{snippet}</Text>
                {session.cwd ? (
                  <Text class="text-muted-foreground text-[11px] font-mono truncate">
                    {`${store.machineDisplayName(session.machineId, session.origin)} · ${basenameOf(session.cwd)}`}
                  </Text>
                ) : null}
              </Button>
            ))
          )}
        </View> : null}
      </View>
    </Scroll>
  );
}
